/// TPT (Topology-Preserving Transform) State Variable Filter.
/// Implements LP, HP, BP, Notch with zero-delay feedback.
/// Based on Vadim Zavalishin's "The Art of VA Filter Design."
use crate::primitives::{flush_denormal, normalized_cutoff_from_hz, normalized_resonance_from_q};

#[derive(Clone, Copy, PartialEq)]
pub enum FilterMode {
    Lowpass,
    Highpass,
    Bandpass,
    Notch,
}

#[derive(Clone)]
pub struct SvfFilter {
    ic1eq: f32,
    ic2eq: f32,
    mode: FilterMode,
    drive: f32,
}

impl SvfFilter {
    pub fn new() -> Self {
        Self {
            ic1eq: 0.0,
            ic2eq: 0.0,
            mode: FilterMode::Lowpass,
            drive: 0.0,
        }
    }

    pub fn set_mode(&mut self, mode: FilterMode) {
        self.mode = mode;
    }

    pub fn set_drive(&mut self, drive: f32) {
        self.drive = drive.clamp(0.0, 10.0);
    }

    /// Process a single sample through the SVF.
    /// `cutoff` in Hz, `resonance` as Q (0.5–20.0), `sample_rate` in Hz.
    #[inline]
    pub fn process(&mut self, input: f32, cutoff: f32, resonance: f32, sample_rate: f32) -> f32 {
        // Pre-warp cutoff frequency
        let g = (std::f32::consts::PI * cutoff / sample_rate).tan();
        let k = 1.0 / resonance.max(0.5);

        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;

        let v3 = input - self.ic2eq;
        let v1 = a1 * self.ic1eq + a2 * v3;
        let v2 = self.ic2eq + a2 * self.ic1eq + a3 * v3;

        // DSP-2: zero-delay-feedback integrator state, unflushed until now.
        self.ic1eq = flush_denormal(2.0 * v1 - self.ic1eq);
        self.ic2eq = flush_denormal(2.0 * v2 - self.ic2eq);

        let output = match self.mode {
            FilterMode::Lowpass => v2,
            FilterMode::Highpass => input - k * v1 - v2,
            FilterMode::Bandpass => v1,
            FilterMode::Notch => input - k * v1,
        };

        // Apply drive/saturation when drive > 0.001
        if self.drive > 0.001 {
            fast_tanh(output * (1.0 + self.drive))
        } else {
            output
        }
    }

    pub fn reset(&mut self) {
        self.ic1eq = 0.0;
        self.ic2eq = 0.0;
    }
}

impl Default for SvfFilter {
    fn default() -> Self {
        Self::new()
    }
}

/// Fast tanh approximation for saturation.
#[inline]
pub fn fast_tanh(x: f32) -> f32 {
    let x2 = x * x;
    x * (27.0 + x2) / (27.0 + 9.0 * x2)
}

/// Moog-style 4-pole ladder filter with tanh saturation per stage.
/// Gives the classic warm, fat low-pass sound. Self-oscillates at high resonance.
#[derive(Clone)]
pub struct MoogLadder {
    s: [f32; 4], // stage states
    drive: f32,
}

impl MoogLadder {
    pub fn new() -> Self {
        Self {
            s: [0.0; 4],
            drive: 0.0,
        }
    }

    pub fn set_drive(&mut self, drive: f32) {
        self.drive = drive;
    }

    pub fn reset(&mut self) {
        self.s = [0.0; 4];
    }

    #[inline]
    pub fn process(&mut self, input: f32, cutoff: f32, resonance: f32, sample_rate: f32) -> f32 {
        let f = (core::f32::consts::PI * cutoff / sample_rate).tan();
        let g = f / (1.0 + f);
        // The knob's Resonance is Q over 0.5–20; the ladder's feedback
        // coefficient spans 0–4, so use the whole Q travel.
        let k = normalized_resonance_from_q(resonance) * 4.0;

        let driven = fast_tanh(input * (1.0 + self.drive));
        let fb = fast_tanh(self.s[3] * k);
        let mut x = driven - fb;

        for i in 0..4 {
            let v = fast_tanh(x);
            let y = g * (v - self.s[i]) + self.s[i];
            self.s[i] = flush_denormal(2.0 * y - self.s[i]);
            x = y;
        }
        x
    }
}

impl Default for MoogLadder {
    fn default() -> Self {
        Self::new()
    }
}

/// TB-303 style diode ladder filter.
/// Asymmetric clipping gives the classic acid squelch.
#[derive(Clone)]
pub struct DiodeLadder {
    s: [f32; 4],
    y: [f32; 4],
    drive: f32,
}

impl DiodeLadder {
    pub fn new() -> Self {
        Self {
            s: [0.0; 4],
            y: [0.0; 4],
            drive: 0.0,
        }
    }

    pub fn set_drive(&mut self, drive: f32) {
        self.drive = drive;
    }

    pub fn reset(&mut self) {
        self.s = [0.0; 4];
        self.y = [0.0; 4];
    }

    #[inline]
    pub fn process(&mut self, input: f32, cutoff: f32, resonance: f32, sample_rate: f32) -> f32 {
        let f = (core::f32::consts::PI * cutoff / sample_rate)
            .min(0.45 * core::f32::consts::PI)
            .tan();
        // The knob's Resonance is Q over 0.5–20; the diode loop's feedback
        // factor spans the full 0–17 across that travel.
        let res = normalized_resonance_from_q(resonance) * 17.0;
        let vt = 0.0256f32;

        let driven = fast_tanh(input * (1.0 + self.drive));
        let fb = self.y[3] * res;
        let x = Self::diode_clip(driven - fb, vt);

        let mut sig = x;
        for i in 0..4 {
            let v = Self::diode_clip(sig - self.s[i], vt);
            let y = f * v + self.s[i];
            self.s[i] = flush_denormal(f * v + y);
            self.y[i] = y;
            sig = y;
        }
        self.y[3]
    }

    #[inline]
    fn diode_clip(x: f32, vt: f32) -> f32 {
        if x > 0.0 {
            fast_tanh(x / vt) * vt
        } else {
            fast_tanh(x / (2.0 * vt)) * 2.0 * vt
        }
    }
}

impl Default for DiodeLadder {
    fn default() -> Self {
        Self::new()
    }
}

/// Formant (vowel) filter — 3 parallel bandpass resonances that morph between vowels.
/// Vowel positions: A(0), E(1), I(2), O(3), U(4)
/// The morph parameter sweeps continuously between them.
#[derive(Clone)]
pub struct FormantFilter {
    /// 3 bandpass filter states (each is a 2nd-order biquad)
    bp: [[f32; 2]; 3], // [formant_index][state: s1, s2]
    drive: f32,
}

// Formant frequency table: [vowel][formant F1, F2, F3] in Hz
const FORMANT_FREQS: [[f32; 3]; 5] = [
    [800.0, 1150.0, 2900.0], // A (as in "father")
    [350.0, 2000.0, 2800.0], // E (as in "bed")
    [270.0, 2140.0, 2950.0], // I (as in "heed")
    [450.0, 800.0, 2830.0],  // O (as in "hose")
    [325.0, 700.0, 2700.0],  // U (as in "hoot")
];

// Formant bandwidth table: [vowel][formant] in Hz
const FORMANT_BW: [[f32; 3]; 5] = [
    [80.0, 90.0, 120.0],
    [60.0, 100.0, 120.0],
    [60.0, 90.0, 100.0],
    [40.0, 80.0, 100.0],
    [50.0, 60.0, 170.0],
];

// Formant gain table: [vowel][formant] linear amplitude
const FORMANT_GAIN: [[f32; 3]; 5] = [
    [1.0, 0.5, 0.25],
    [1.0, 0.5, 0.3],
    [1.0, 0.35, 0.25],
    [1.0, 0.35, 0.2],
    [1.0, 0.3, 0.15],
];

/// Map the Cutoff knob's 20 Hz–20 kHz span onto the Formant morph parameter.
///
/// The panel's Cutoff control is logarithmic, so the morph follows the same
/// equal-ratio taper: equal travel steps cross equal shares of the five
/// vowels. A hertz-linear map pinned everything above 5 kHz on "U".
pub(crate) fn formant_morph_from_cutoff(cutoff: f32) -> f32 {
    normalized_cutoff_from_hz(cutoff) * 4.0
}

impl FormantFilter {
    pub fn new() -> Self {
        Self {
            bp: [[0.0; 2]; 3],
            drive: 0.0,
        }
    }

    pub fn set_drive(&mut self, drive: f32) {
        self.drive = drive;
    }

    pub fn reset(&mut self) {
        self.bp = [[0.0; 2]; 3];
    }

    /// Process one sample. `morph` sweeps 0.0–4.0 across the 5 vowels.
    /// `resonance` here controls the Q scaling (higher = more resonant formants).
    #[inline]
    pub fn process(&mut self, input: f32, morph: f32, resonance: f32, sample_rate: f32) -> f32 {
        let sample_rate = sample_rate.max(1.0);
        let max_freq = sample_rate * 0.45;
        let min_freq = 20.0_f32.min(max_freq);
        let morph = morph.clamp(0.0, 3.999);
        let idx = morph as usize;
        let frac = morph - idx as f32;
        let next = (idx + 1).min(4);

        let driven = if self.drive > 0.001 {
            fast_tanh(input * (1.0 + self.drive))
        } else {
            input
        };

        let mut out = 0.0f32;
        let q_scale = (0.5 + resonance.max(0.0) * 0.3).max(0.1); // resonance affects bandwidth

        for f in 0..3 {
            // Interpolate formant parameters between adjacent vowels
            let freq = (FORMANT_FREQS[idx][f] * (1.0 - frac) + FORMANT_FREQS[next][f] * frac)
                .clamp(min_freq, max_freq);
            let bw = (FORMANT_BW[idx][f] * (1.0 - frac) + FORMANT_BW[next][f] * frac) / q_scale;
            let gain = FORMANT_GAIN[idx][f] * (1.0 - frac) + FORMANT_GAIN[next][f] * frac;

            // RBJ constant-0dB-peak 2nd-order bandpass biquad
            let w0 = core::f32::consts::TAU * freq / sample_rate;
            let cos_w0 = w0.cos();
            let sin_w0 = w0.sin();
            let q = (freq / bw.max(1.0)).max(0.1);
            let alpha = sin_w0 / (2.0 * q);

            let a0_inv = 1.0 / (1.0 + alpha);
            let b0 = alpha * a0_inv;
            let a1 = -2.0 * cos_w0 * a0_inv;
            let a2 = (1.0 - alpha) * a0_inv;

            // Direct form II transposed (b1 = 0, b2 = -b0)
            let y = b0 * driven + self.bp[f][0];
            self.bp[f][0] = flush_denormal(-a1 * y + self.bp[f][1]);
            self.bp[f][1] = flush_denormal(-b0 * driven - a2 * y);

            out += y * gain;
        }

        out
    }
}

impl Default for FormantFilter {
    fn default() -> Self {
        Self::new()
    }
}

/// Korg MS-20 style HP → LP filter.
///
/// Both two-pole sections use topology-preserving trapezoidal integrators. This
/// keeps their state transition inside the stable region as cutoff approaches
/// Nyquist; an explicit-Euler update here previously amplified even a 1e-12
/// impulse to infinity.
#[derive(Clone)]
pub struct Ms20Filter {
    hp_s1: f32,
    hp_s2: f32,
    lp_s1: f32,
    lp_s2: f32,
    drive: f32,
}

impl Ms20Filter {
    pub fn new() -> Self {
        Self {
            hp_s1: 0.0,
            hp_s2: 0.0,
            lp_s1: 0.0,
            lp_s2: 0.0,
            drive: 0.0,
        }
    }

    pub fn set_drive(&mut self, drive: f32) {
        self.drive = drive;
    }

    pub fn reset(&mut self) {
        self.hp_s1 = 0.0;
        self.hp_s2 = 0.0;
        self.lp_s1 = 0.0;
        self.lp_s2 = 0.0;
    }

    #[inline]
    pub fn process(&mut self, input: f32, cutoff: f32, resonance: f32, sample_rate: f32) -> f32 {
        let sample_rate = sample_rate.max(1.0);
        let max_cutoff = (sample_rate * 0.45).clamp(20.0, 20_000.0);
        let g = (core::f32::consts::PI * cutoff.clamp(20.0, max_cutoff) / sample_rate).tan();
        // The HP and LP sections are cascaded, so assigning the full Q to
        // both would multiply their resonant gains. Split the declared Q
        // equally in log space: each section receives sqrt(Q), and the
        // cascade retains the requested overall resonant gain.
        let section_q = resonance.clamp(0.5, 20.0).sqrt();
        let damping = 1.0 / section_q;

        let driven = if self.drive > 0.001 {
            fast_tanh(input * (1.0 + self.drive))
        } else {
            input
        };

        let (_, hp) = Self::process_section(driven, g, damping, &mut self.hp_s1, &mut self.hp_s2);
        let (lp, _) = Self::process_section(hp, g, damping, &mut self.lp_s1, &mut self.lp_s2);

        // Remove one section's center-frequency gain. The cascade therefore
        // remains resonant while its peak grows with sqrt(Q), not Q, across
        // the public control range.
        lp / section_q.max(1.0)
    }

    #[inline]
    fn process_section(
        input: f32,
        g: f32,
        damping: f32,
        state_1: &mut f32,
        state_2: &mut f32,
    ) -> (f32, f32) {
        let a1 = 1.0 / (1.0 + g * (g + damping));
        let a2 = g * a1;
        let a3 = g * a2;
        let v3 = input - *state_2;
        let bandpass = a1 * *state_1 + a2 * v3;
        let lowpass = *state_2 + a2 * *state_1 + a3 * v3;

        *state_1 = flush_denormal(2.0 * bandpass - *state_1);
        *state_2 = flush_denormal(2.0 * lowpass - *state_2);

        let highpass = input - damping * bandpass - lowpass;
        (lowpass, highpass)
    }
}

impl Default for Ms20Filter {
    fn default() -> Self {
        Self::new()
    }
}

/// Oberheim SEM filter — 12dB/oct state variable with continuous LP→Notch→HP morph.
/// Gentler slope than Moog, creamy character from internal soft-clipping.
#[derive(Clone)]
pub struct SemFilter {
    ic1eq: f32,
    ic2eq: f32,
    drive: f32,
}

impl SemFilter {
    pub fn new() -> Self {
        Self {
            ic1eq: 0.0,
            ic2eq: 0.0,
            drive: 0.0,
        }
    }

    pub fn set_drive(&mut self, drive: f32) {
        self.drive = drive;
    }

    pub fn reset(&mut self) {
        self.ic1eq = 0.0;
        self.ic2eq = 0.0;
    }

    /// Process one sample. `morph` sweeps continuously across:
    /// 0.0 = LP, 0.5 = Notch (LP + HP), 1.0 = HP.
    #[inline]
    pub fn process(
        &mut self,
        input: f32,
        cutoff: f32,
        resonance: f32,
        morph: f32,
        sample_rate: f32,
    ) -> f32 {
        let sample_rate = sample_rate.max(1.0);
        let max_cutoff = (sample_rate * 0.45).min(20_000.0);
        let min_cutoff = 20.0_f32.min(max_cutoff);
        let g = (core::f32::consts::PI * cutoff.clamp(min_cutoff, max_cutoff) / sample_rate).tan();
        let k = 1.0 / resonance.clamp(0.5, 20.0);

        let x = if self.drive > 0.001 {
            fast_tanh(input * (1.0 + self.drive))
        } else {
            input
        };

        // TPT SVF core (same topology as SvfFilter and Ms20Filter)
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;
        let v3 = x - self.ic2eq;
        let v1 = a1 * self.ic1eq + a2 * v3;
        let v2 = self.ic2eq + a2 * self.ic1eq + a3 * v3;
        self.ic1eq = flush_denormal(2.0 * v1 - self.ic1eq);
        self.ic2eq = flush_denormal(2.0 * v2 - self.ic2eq);

        let lp = v2;
        let hp = x - k * v1 - v2;
        let notch = lp + hp; // notch = LP + HP

        // Continuous LP → Notch → HP morph
        let m = morph.clamp(0.0, 1.0);
        if m <= 0.5 {
            let t = m * 2.0;
            lp * (1.0 - t) + notch * t
        } else {
            let t = (m - 0.5) * 2.0;
            notch * (1.0 - t) + hp * t
        }
    }
}

impl Default for SemFilter {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::{formant_morph_from_cutoff, FormantFilter, Ms20Filter, SemFilter};

    fn measure_sine_peak(
        mut render_sample: impl FnMut(f32) -> f32,
        freq: f32,
        sample_rate: f32,
    ) -> f32 {
        let settle_frames = 8_192;
        let measure_frames = 4_096;
        let phase_inc = core::f32::consts::TAU * freq / sample_rate;
        let mut peak = 0.0_f32;
        for frame in 0..(settle_frames + measure_frames) {
            let input = (frame as f32 * phase_inc).sin();
            let output = render_sample(input);
            assert!(
                output.is_finite(),
                "filter diverged to {output} at frame {frame} for {freq} Hz"
            );
            if frame >= settle_frames {
                peak = peak.max(output.abs());
            }
        }
        peak
    }

    #[test]
    fn ms20_state_remains_finite_after_near_zero_excitation() {
        let mut filter = Ms20Filter::new();
        let mut peak = 0.0_f32;

        for frame in 0..48_000 {
            let input = if frame == 0 { 1e-12 } else { 0.0 };
            let output = filter.process(input, 20_000.0, 1.0, 48_000.0);
            assert!(
                output.is_finite(),
                "MS-20 state diverged at frame {frame}: {output}"
            );
            peak = peak.max(output.abs());
        }

        assert!(
            peak < 1e-6,
            "near-zero excitation grew to {peak}; the filter state is unstable"
        );
    }

    #[test]
    fn sem_filter_remains_finite_and_bounded_across_legal_resonances_and_cutoffs() {
        let sample_rate = 44_100.0_f32;
        let resonances = [0.5_f32, 0.707, 1.0, 2.0, 4.0, 10.0, 20.0];
        let cutoffs = [200.0_f32, 1_000.0, 18_000.0, 20_000.0];
        let morphs = [0.0_f32, 0.5, 1.0];

        for &res in &resonances {
            for &cutoff in &cutoffs {
                for &morph in &morphs {
                    let mut filter = SemFilter::new();
                    let mut max_abs = 0.0_f32;
                    let mut tail_peak = 0.0_f32;

                    for frame in 0..2_048 {
                        let input = if frame == 0 { 1.0 } else { 0.0 };
                        let output = filter.process(input, cutoff, res, morph, sample_rate);
                        assert!(
                            output.is_finite() && output.abs() < 100.0,
                            "SemFilter diverged at frame {frame} (res={res}, cutoff={cutoff}, morph={morph}): {output}"
                        );
                        max_abs = max_abs.max(output.abs());
                        if frame >= 1_536 {
                            tail_peak = tail_peak.max(output.abs());
                        }
                    }

                    assert!(
                        max_abs > 0.0,
                        "SemFilter produced silence (res={res}, cutoff={cutoff}, morph={morph})"
                    );
                    if cutoff == 1_000.0 && res <= 4.0 {
                        assert!(
                            tail_peak < 1e-2,
                            "SemFilter failed to damp impulse tail (res={res}, cutoff={cutoff}, morph={morph}): tail_peak={tail_peak}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn sem_filter_dc_response_and_resonant_peak_scale_with_resonance() {
        let sample_rate = 48_000.0_f32;
        let cutoff = 1_000.0_f32;

        // DC passes in LP (morph=0.0) and Notch (morph=0.5), attenuated in HP (morph=1.0).
        let mut lp_filter = SemFilter::new();
        let mut notch_filter = SemFilter::new();
        let mut hp_filter = SemFilter::new();
        let mut lp_dc = 0.0_f32;
        let mut notch_dc = 0.0_f32;
        let mut hp_dc = 0.0_f32;
        for _ in 0..4_096 {
            lp_dc = lp_filter.process(1.0, cutoff, 1.0, 0.0, sample_rate);
            notch_dc = notch_filter.process(1.0, cutoff, 1.0, 0.5, sample_rate);
            hp_dc = hp_filter.process(1.0, cutoff, 1.0, 1.0, sample_rate);
        }
        assert!(
            (lp_dc - 1.0).abs() < 1e-3,
            "SemFilter LP DC gain should be ~1.0, got {lp_dc}"
        );
        assert!(
            (notch_dc - 1.0).abs() < 1e-3,
            "SemFilter Notch DC gain should be ~1.0, got {notch_dc}"
        );
        assert!(
            hp_dc.abs() < 1e-3,
            "SemFilter HP DC gain should be ~0.0, got {hp_dc}"
        );

        // Notch mode attenuates the cutoff frequency.
        let mut notch_at_cutoff = SemFilter::new();
        let notch_peak = measure_sine_peak(
            |x| notch_at_cutoff.process(x, cutoff, 1.0, 0.5, sample_rate),
            cutoff,
            sample_rate,
        );
        assert!(
            notch_peak < 0.05,
            "SemFilter Notch should reject cutoff frequency, got peak {notch_peak}"
        );

        // In LP mode, peak gain at cutoff increases proportionally with resonance across 0.707..=20.0.
        let measure_lp_cutoff_peak = |res: f32| {
            let mut filter = SemFilter::new();
            measure_sine_peak(
                |x| filter.process(x, cutoff, res, 0.0, sample_rate),
                cutoff,
                sample_rate,
            )
        };
        let peak_q07 = measure_lp_cutoff_peak(0.707);
        let peak_q2 = measure_lp_cutoff_peak(2.0);
        let peak_q8 = measure_lp_cutoff_peak(8.0);
        let peak_q20 = measure_lp_cutoff_peak(20.0);

        assert!(
            (peak_q07 - 0.707).abs() < 0.05,
            "SemFilter LP cutoff gain at Q=0.707 should be ~0.707, got {peak_q07}"
        );
        assert!(
            (peak_q2 - 2.0).abs() < 0.15,
            "SemFilter LP cutoff gain at Q=2.0 should be ~2.0, got {peak_q2}"
        );
        assert!(
            (peak_q8 - 8.0).abs() < 0.5,
            "SemFilter LP cutoff gain at Q=8.0 should be ~8.0, got {peak_q8}"
        );
        assert!(
            peak_q20 > peak_q8 * 2.0 && peak_q20 < 22.0,
            "SemFilter LP cutoff gain at Q=20.0 should scale near 20.0, got {peak_q20} (Q=8 was {peak_q8})"
        );
    }

    #[test]
    fn formant_filter_vowel_a_peaks_at_formants_and_sharpens_with_resonance() {
        let sample_rate = 48_000.0_f32;
        let morph_a = 0.0_f32; // Vowel A: F1=800 Hz (gain 1.0), F2=1150 Hz (gain 0.5), F3=2900 Hz

        let measure = |freq: f32, resonance: f32| {
            let mut filter = FormantFilter::new();
            measure_sine_peak(
                |x| filter.process(x, morph_a, resonance, sample_rate),
                freq,
                sample_rate,
            )
        };

        let f1_low_res = measure(800.0, 1.0);
        let f2_low_res = measure(1_150.0, 1.0);
        let off_low_250 = measure(250.0, 1.0);
        let off_low_1800 = measure(1_800.0, 1.0);

        assert!(
            f1_low_res > 0.85 && f1_low_res < 1.3,
            "Vowel A F1 (800 Hz) should peak near unity gain, got {f1_low_res}"
        );
        assert!(
            f2_low_res > 0.4,
            "Vowel A F2 (1150 Hz) should have clear formant response, got {f2_low_res}"
        );
        assert!(
            off_low_250 < f1_low_res * 0.25,
            "Off-formant 250 Hz ({off_low_250}) should be strongly attenuated vs F1 ({f1_low_res})"
        );
        assert!(
            off_low_1800 < f1_low_res * 0.35 && off_low_1800 < f2_low_res * 0.6,
            "Off-formant 1800 Hz ({off_low_1800}) should be attenuated vs F1 ({f1_low_res}) and F2 ({f2_low_res})"
        );

        // Increasing resonance must narrow/sharpen selectivity (lower off-formant leakage),
        // while keeping the F1 peak near unity (constant-0dB-peak RBJ bandpass).
        let f1_high_res = measure(800.0, 10.0);
        let off_high_250 = measure(250.0, 10.0);
        let off_high_1800 = measure(1_800.0, 10.0);

        assert!(
            f1_high_res > 0.85 && f1_high_res < 1.25,
            "Vowel A F1 peak should stay near unity at high resonance, got {f1_high_res}"
        );
        assert!(
            off_high_250 < off_low_250 * 0.5,
            "Higher resonance must narrow formant skirts at 250 Hz: res=10 ({off_high_250}) vs res=1 ({off_low_250})"
        );
        assert!(
            off_high_1800 < off_low_1800 * 0.5,
            "Higher resonance must narrow formant skirts at 1800 Hz: res=10 ({off_high_1800}) vs res=1 ({off_low_1800})"
        );
    }

    #[test]
    fn formant_filter_clamps_below_nyquist_and_flushes_denormals() {
        // Low sample rate where F3 (2900 Hz) exceeds Nyquist (2000 Hz at 4000 Hz SR).
        for &morph in &[0.0_f32, 1.0, 2.0, 3.0, 4.0] {
            let mut filter = FormantFilter::new();
            for frame in 0..1_024 {
                let input = if frame == 0 { 1.0 } else { 0.0 };
                let output = filter.process(input, morph, 4.0, 4_000.0);
                assert!(
                    output.is_finite() && output.abs() < 10.0,
                    "FormantFilter diverged at low SR (morph={morph}, frame={frame}): {output}"
                );
            }
        }

        // Subnormal state flush: decaying impulse followed by silence must decay to the
        // normal-float floor without ever entering the IEEE-754 subnormal range.
        let mut filter = FormantFilter::new();
        let _ = filter.process(1e-30, 0.0, 1.0, 48_000.0);
        for frame in 0..16_384 {
            let output = filter.process(0.0, 0.0, 1.0, 48_000.0);
            assert!(output.is_finite());
            for (band, state) in filter.bp.iter().enumerate() {
                assert!(
                    !state[0].is_subnormal() && !state[1].is_subnormal(),
                    "FormantFilter band {band} entered subnormal state at frame {frame}: {state:?}"
                );
            }
        }
        for (band, state) in filter.bp.iter().enumerate() {
            assert!(
                state[0].abs() < 1e-35 && state[1].abs() < 1e-35,
                "FormantFilter band {band} failed to decay to the denormal boundary: {state:?}"
            );
        }
    }

    #[test]
    fn filter_knob_travel_formant_morph_spreads_the_cutoff_span_logarithmically() {
        // 20 Hz–20 kHz is three decades; the knob's midpoint is the geometric
        // centre, halfway through the four-step vowel morph. A hertz-linear
        // map put that midpoint at 1.0 instead of 2.0.
        let midpoint_hz = (20.0_f32 * 20_000.0).sqrt();
        for (cutoff, expected) in [
            (20.0_f32, 0.0_f32),
            (200.0, 4.0 / 3.0),
            (midpoint_hz, 2.0),
            (2_000.0, 8.0 / 3.0),
            (20_000.0, 4.0),
        ] {
            let morph = formant_morph_from_cutoff(cutoff);
            assert!(
                (morph - expected).abs() < 1e-5,
                "Cutoff {cutoff} Hz mapped to morph {morph}, expected {expected}"
            );
        }
    }
}
