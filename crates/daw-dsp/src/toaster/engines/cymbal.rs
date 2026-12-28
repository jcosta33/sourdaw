//! Cymbal/ride synthesis.
//!
//! Legacy cymbals use a square oscillator bank and two moving bandpasses.
//! Explicit ride and crash pads excite a plate whose modes ring over filtered noise.

use super::lfsr::Lfsr31;

use crate::params::{DECAY, DRIVE, TONE, TUNE};
use crate::primitives::{flush_denormal, pole_from_ms};
use std::f32::consts::TAU;

/// Inharmonic frequency ratios for metallic cymbal spectrum.
/// Wider spread than hi-hat ratios for a more complex, washy sound.
const RATIOS: [f32; 8] = [1.0, 1.34, 1.65, 1.98, 2.37, 2.83, 3.36, 3.92];

/// Stable values carried by the kit's optional numeric `cymbal_articulation` pad parameter.
#[derive(Clone, Copy)]
pub enum CymbalArticulation {
    Legacy,
    Ride,
    Crash,
}

impl CymbalArticulation {
    pub(crate) fn from_pad_value(value: f32) -> Self {
        match value {
            1.0 => Self::Ride,
            2.0 => Self::Crash,
            _ => Self::Legacy,
        }
    }
}

pub struct CymbalEngine {
    strike: Option<CymbalStrike>,
    oscillators: [f32; 8], // phases
    freqs: [f32; 8],
    // Bandpass filter states (SVF)
    bp1_state: [f32; 2],
    bp2_state: [f32; 2],
    amp_env: f32,
    decay_coeff: f32,
    shimmer_phase: f32,
    shimmer_rate: f32,
    // Parameters
    base_freq: f32,
    decay: f32,         // seconds
    tone: f32,          // mix between low and high bandpass (0-1)
    shimmer_depth: f32, // how much the LFO modulates bandpass freq
    bp1_freq: f32,      // lower bandpass center
    bp2_freq: f32,      // upper bandpass center
}

impl CymbalEngine {
    pub fn new(_sample_rate: f32) -> Self {
        Self {
            strike: None,
            oscillators: [0.0; 8],
            freqs: [0.0; 8],
            bp1_state: [0.0; 2],
            bp2_state: [0.0; 2],
            amp_env: 0.0,
            decay_coeff: 0.0,
            shimmer_phase: 0.0,
            shimmer_rate: 0.7, // ~0.7Hz LFO
            base_freq: 260.0,
            decay: 2.0,
            tone: 0.5,
            shimmer_depth: 0.15,
            bp1_freq: 2500.0,
            bp2_freq: 5500.0,
        }
    }

    pub fn trigger(&mut self, velocity: f32, sample_rate: f32) {
        self.strike = None;
        self.oscillators = [0.0; 8];
        self.bp1_state = [0.0; 2];
        self.bp2_state = [0.0; 2];
        self.amp_env = velocity;
        self.shimmer_phase = 0.0;

        // Compute per-oscillator frequencies from ratios
        for (freq, ratio) in self.freqs.iter_mut().zip(RATIOS) {
            *freq = self.base_freq * ratio;
        }

        let safe_decay = self.decay.max(0.001);
        self.decay_coeff = (-1.0 / (safe_decay * sample_rate)).exp();
    }

    pub fn trigger_pad(
        &mut self,
        articulation: CymbalArticulation,
        velocity: f32,
        level: f32,
        sample_rate: f32,
    ) {
        let voicing = match articulation {
            CymbalArticulation::Legacy => {
                self.trigger(level, sample_rate);
                return;
            }
            CymbalArticulation::Ride => &RIDE,
            CymbalArticulation::Crash => &CRASH,
        };
        self.strike = Some(CymbalStrike::new(voicing, self, velocity, sample_rate));
        self.amp_env = level;
        self.decay_coeff = 1.0;
    }

    pub fn release(&mut self) {
        // For crash cymbals, release can choke to a fast decay
        // Roughly ~20ms fade
        self.decay_coeff = 0.9995;
    }

    pub fn tick(&mut self, sample_rate: f32) -> f32 {
        if self.amp_env < 1e-6 {
            return 0.0;
        }

        if let Some(strike) = &mut self.strike {
            self.amp_env *= self.decay_coeff;
            return strike.tick() * self.amp_env;
        }

        // Sum 8 square oscillators at metallic inharmonic ratios
        let mut sum = 0.0_f32;
        for i in 0..8 {
            self.oscillators[i] += self.freqs[i] / sample_rate;
            if self.oscillators[i] >= 1.0 {
                self.oscillators[i] -= 1.0;
            }
            // Square wave: sign of sine
            let sq = if (self.oscillators[i] * TAU).sin() >= 0.0 {
                1.0
            } else {
                -1.0
            };
            sum += sq;
        }
        sum /= 8.0;

        // Shimmer: slow LFO modulates bandpass center frequencies
        self.shimmer_phase += self.shimmer_rate / sample_rate;
        if self.shimmer_phase >= 1.0 {
            self.shimmer_phase -= 1.0;
        }
        let lfo = (self.shimmer_phase * TAU).sin() * self.shimmer_depth;

        // Bandpass 1 (lower, more body)
        let bp1_center = self.bp1_freq * (1.0 + lfo);
        let bp1_out = self.svf_bandpass(sum, bp1_center, 1.5, sample_rate, true);

        // Bandpass 2 (higher, shimmer)
        let bp2_center = self.bp2_freq * (1.0 + lfo * 0.7);
        let bp2_out = self.svf_bandpass(sum, bp2_center, 1.5, sample_rate, false);

        // Mix bandpasses based on tone
        let filtered = bp1_out * (1.0 - self.tone) + bp2_out * self.tone;

        // Amplitude envelope
        self.amp_env *= self.decay_coeff;

        filtered * self.amp_env
    }

    /// SVF bandpass using two independent state pairs.
    fn svf_bandpass(
        &mut self,
        input: f32,
        freq: f32,
        q: f32,
        sample_rate: f32,
        is_first: bool,
    ) -> f32 {
        let g = (TAU * freq / sample_rate * 0.5).tan();
        let k = 1.0 / q;
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;

        let state = if is_first {
            &mut self.bp1_state
        } else {
            &mut self.bp2_state
        };

        let v3 = input - state[1];
        let v1 = a1 * state[0] + a2 * v3;
        let v2 = state[1] + a2 * state[0] + a3 * v3;
        state[0] = 2.0 * v1 - state[0];
        state[1] = 2.0 * v2 - state[1];

        v1 // bandpass output
    }

    pub fn is_active(&self) -> bool {
        self.amp_env > 1e-6 && self.strike.as_ref().is_none_or(CymbalStrike::is_active)
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        match name {
            DECAY => {
                // Normalize 0-1 to amp decay range 0.5-8.0s
                let v = value.clamp(0.0, 1.0);
                self.decay = 0.5 + v * 7.5;
            }
            TUNE => {
                // Shift all oscillator frequencies by semitones from default 260Hz
                let ratio = 2.0f32.powf(value.clamp(-24.0, 24.0) / 12.0);
                self.base_freq = (260.0 * ratio).clamp(100.0, 600.0);
            }
            TONE => self.tone = value.clamp(0.0, 1.0),
            DRIVE => {
                // 0-10 drive: increase shimmer depth for more aggressive character
                let v = value.clamp(0.0, 10.0);
                self.shimmer_depth = v / 10.0 * 0.5;
            }
            "shimmer_rate" => self.shimmer_rate = value.clamp(0.1, 5.0),
            "shimmer_depth" => self.shimmer_depth = value.clamp(0.0, 0.5),
            "bp1_freq" => self.bp1_freq = value.clamp(500.0, 5000.0),
            "bp2_freq" => self.bp2_freq = value.clamp(3000.0, 12000.0),
            _ => {}
        }
    }
}

const MODE_COUNT: usize = 6;

struct CymbalVoicing {
    // Frequency (Hz), strike gain, and decay time constant (ms).
    modes: [(f32, f32, f32); MODE_COUNT],
    edge_gain: f32,
    edge_ms: f32,
    wash_gain: f32,
    wash_velocity: f32,
    wash_rise_ms: f32,
    wash_decay_ms: f32,
}

// The ride carries the beat in inharmonic plate modes with a little short stick
// noise. The crash prioritizes edge noise and a slower-building, denser wash.
// Its weak, more quickly damped modes add metal without leaving a pitched tail.
const RIDE: CymbalVoicing = CymbalVoicing {
    modes: [
        (1537.0, 0.074, 103.0),
        (2083.0, 0.110, 125.0),
        (2771.0, 0.054, 88.0),
        (3451.0, 0.065, 65.0),
        (4621.0, 0.046, 41.0),
        (6247.0, 0.026, 28.0),
    ],
    edge_gain: 0.21,
    edge_ms: 2.2,
    wash_gain: 0.052,
    wash_velocity: 0.058,
    wash_rise_ms: 4.0,
    wash_decay_ms: 155.0,
};

const CRASH: CymbalVoicing = CymbalVoicing {
    modes: [
        (923.0, 0.022, 57.0),
        (1351.0, 0.028, 69.0),
        (1853.0, 0.024, 43.0),
        (2581.0, 0.030, 41.0),
        (4231.0, 0.022, 26.0),
        (6929.0, 0.017, 22.0),
    ],
    edge_gain: 0.21,
    edge_ms: 9.0,
    wash_gain: 0.27,
    wash_velocity: 0.38,
    wash_rise_ms: 12.0,
    wash_decay_ms: 420.0,
};

struct PlateMode {
    current: f32,
    previous: f32,
    feedback: f32,
    radius_squared: f32,
}

impl PlateMode {
    fn new(hz: f32, gain: f32, decay_ms: f32, sample_rate: f32) -> Self {
        let angle = TAU * hz.min(0.44 * sample_rate) / sample_rate;
        let (sin, cos) = angle.sin_cos();
        let radius = pole_from_ms(decay_ms, sample_rate);
        Self {
            current: gain * sin,
            previous: 0.0,
            feedback: 2.0 * radius * cos,
            radius_squared: radius * radius,
        }
    }

    fn tick(&mut self) -> f32 {
        // The resonator starts at its impulse response; no per-sample trig.
        let output = self.current;
        self.current = flush_denormal(self.feedback * output - self.radius_squared * self.previous);
        self.previous = output;
        output
    }
}

struct CymbalStrike {
    modes: [PlateMode; MODE_COUNT],
    noise: Lfsr31,
    low: f32,
    high: f32,
    low_coefficient: f32,
    high_coefficient: f32,
    edge: f32,
    edge_pole: f32,
    wash_gain: f32,
    wash_rise: f32,
    wash_rise_pole: f32,
    wash_tail: f32,
    wash_tail_pole: f32,
    brightness: f32,
}

impl CymbalStrike {
    fn new(
        voicing: &CymbalVoicing,
        engine: &CymbalEngine,
        velocity: f32,
        sample_rate: f32,
    ) -> Self {
        let pitch = engine.base_freq / 260.0;
        let decay_scale = 0.45 + (engine.decay - 0.5) * 0.55 / 3.75;
        let brightness = engine.tone + (velocity - 0.5) * 0.35;
        let modes = voicing.modes.map(|(hz, gain, decay_ms)| {
            let tilt = (brightness - 0.5) * (hz / 3400.0 - 1.0);
            PlateMode::new(
                pitch * hz,
                gain * (1.0 + tilt),
                decay_ms * decay_scale,
                sample_rate,
            )
        });
        Self {
            modes,
            noise: Lfsr31::new(0x51AF_35D9),
            low: 0.0,
            high: 0.0,
            low_coefficient: 1.0 - (-TAU * 1150.0 / sample_rate).exp(),
            high_coefficient: 1.0 - (-TAU * 5100.0 / sample_rate).exp(),
            edge: voicing.edge_gain * (0.7 + 0.45 * velocity + 0.55 * engine.shimmer_depth),
            edge_pole: pole_from_ms(voicing.edge_ms, sample_rate),
            wash_gain: voicing.wash_gain + voicing.wash_velocity * velocity * velocity,
            wash_rise: 1.0,
            wash_rise_pole: pole_from_ms(voicing.wash_rise_ms, sample_rate),
            wash_tail: 1.0,
            wash_tail_pole: pole_from_ms(voicing.wash_decay_ms * decay_scale, sample_rate),
            brightness: brightness.clamp(0.0, 1.0),
        }
    }

    fn tick(&mut self) -> f32 {
        let noise = self.noise.step();
        self.low += self.low_coefficient * (noise - self.low);
        self.high += self.high_coefficient * (noise - self.high);

        let edge = (noise - self.high) * self.edge;
        let mid_wash = self.high - self.low;
        // The upper band is loudest as the plate opens, then gives way to
        // the middle band as its shorter-lived high frequencies die out.
        let high_wash = (noise - self.high) * (0.15 + self.brightness * self.wash_tail);
        let wash =
            (mid_wash + high_wash) * self.wash_gain * (1.0 - self.wash_rise) * self.wash_tail;

        self.edge = flush_denormal(self.edge * self.edge_pole);
        self.wash_rise = flush_denormal(self.wash_rise * self.wash_rise_pole);
        self.wash_tail *= self.wash_tail_pole;

        self.modes.iter_mut().map(PlateMode::tick).sum::<f32>() + edge + wash
    }

    fn is_active(&self) -> bool {
        // The wash pole is slower than every plate mode and the edge.
        self.wash_tail > 1e-5
    }
}
