//! FM/Loopback FM percussion engine.
//! Produces metallic, bell-like, and pitched percussive sounds.
//! One operator with self-feedback + a second modulator operator.

use crate::params::{DECAY, DRIVE, TONE, TUNE};
use core::f32::consts::TAU;

const DEFAULT_BASE_FREQ: f32 = 200.0;
const MAX_MOD_AMOUNT: f32 = 8.0;

pub struct FmPercEngine {
    // Carrier
    carrier_phase: f32,
    carrier_freq: f32,
    y_prev: f32, // previous output for feedback

    // Modulator
    mod_phase: f32,
    mod_ratio: f32,  // freq ratio to carrier
    mod_amount: f32, // modulation depth

    // Feedback
    feedback: f32, // self-feedback amount (0-1)

    // Envelopes
    amp_env: f32,
    amp_decay_coeff: f32,
    mod_env: f32, // modulation index envelope (decays fast for metallic attack)
    mod_decay_coeff: f32,

    // Params
    base_freq: f32,
    tune_ratio: f32,
    drive: f32,
    // Amp decay in seconds, stored by the DECAY arm and turned into a
    // per-sample coefficient in `trigger` with the trigger's sample rate.
    decay_s: f32,
    active: bool,
}

impl FmPercEngine {
    pub fn new(_sample_rate: f32) -> Self {
        Self {
            carrier_phase: 0.0,
            carrier_freq: 200.0,
            y_prev: 0.0,
            mod_phase: 0.0,
            mod_ratio: 3.0,
            mod_amount: 1.5,
            feedback: 0.3,
            amp_env: 0.0,
            amp_decay_coeff: 0.0,
            mod_env: 0.0,
            mod_decay_coeff: 0.0,
            base_freq: DEFAULT_BASE_FREQ,
            tune_ratio: 1.0,
            drive: 0.0,
            decay_s: 0.2,
            active: false,
        }
    }

    pub fn trigger(&mut self, velocity: f32, sample_rate: f32) {
        self.carrier_phase = 0.0;
        self.mod_phase = 0.0;
        self.y_prev = 0.0;
        self.amp_env = velocity;
        self.mod_env = 1.0;
        self.carrier_freq = self.base_freq * self.tune_ratio;
        // Amp decays over the pad's Decay (clamp to avoid division by zero)
        let safe_amp_decay = self.decay_s.max(0.001);
        self.amp_decay_coeff = (-1.0 / (safe_amp_decay * sample_rate)).exp();
        // Mod index decays much faster (~20ms) for metallic attack
        let safe_mod_decay = 0.02_f32.max(0.001);
        self.mod_decay_coeff = (-1.0 / (safe_mod_decay * sample_rate)).exp();
        self.active = true;
    }

    pub fn release(&mut self) {
        // FM percussion is typically one-shot, release just accelerates decay
        self.amp_decay_coeff *= 0.95;
    }

    #[inline]
    pub fn tick(&mut self, sample_rate: f32) -> f32 {
        if !self.active {
            return 0.0;
        }

        // Envelopes
        self.amp_env *= self.amp_decay_coeff;
        self.mod_env *= self.mod_decay_coeff;

        if self.amp_env < 1e-6 {
            self.active = false;
            return 0.0;
        }

        // Modulator
        let mod_freq = self.carrier_freq * self.mod_ratio;
        self.mod_phase += mod_freq / sample_rate;
        if self.mod_phase >= 1.0 {
            self.mod_phase -= 1.0;
        }
        let mod_out = (self.mod_phase * TAU).sin() * self.mod_amount * self.mod_env;

        // Carrier with feedback + modulator input
        let fb = self.y_prev * self.feedback;
        let carrier_out = (self.carrier_phase * TAU + mod_out + fb).sin();

        self.carrier_phase += self.carrier_freq / sample_rate;
        if self.carrier_phase >= 1.0 {
            self.carrier_phase -= 1.0;
        }
        self.y_prev = carrier_out;

        // Apply drive
        let output = if self.drive > 0.001 {
            let x = carrier_out * (1.0 + self.drive * 3.0);
            let x2 = x * x;
            x * (27.0 + x2) / (27.0 + 9.0 * x2) // fast_tanh approx
        } else {
            carrier_out
        };

        output * self.amp_env
    }

    pub fn is_active(&self) -> bool {
        self.active
    }

    pub fn reset_engine_params(&mut self) {
        self.base_freq = DEFAULT_BASE_FREQ;
        self.mod_ratio = 3.0;
        self.mod_amount = 1.5;
        self.feedback = 0.3;
    }

    pub(super) fn set_authored_mod_amount(&mut self, amount: f32, tone: Option<f32>) {
        let anchor = amount.clamp(0.0, MAX_MOD_AMOUNT);
        self.mod_amount = match tone {
            Some(tone) if tone < 0.5 => anchor * (tone.max(0.0) * 2.0),
            Some(tone) if tone > 0.5 => {
                let blend = tone.min(1.0) * 2.0 - 1.0;
                anchor * (1.0 - blend) + MAX_MOD_AMOUNT * blend
            }
            _ => anchor,
        };
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        match name {
            DECAY => {
                // Normalize 0-1 to amp decay range 0.02-2.0s; the per-sample
                // coefficient is derived in `trigger` from the sample rate.
                let v = value.clamp(0.0, 1.0);
                self.decay_s = 0.02 + v * 1.98;
            }
            TUNE => {
                self.tune_ratio = 2.0f32.powf(value.clamp(-24.0, 24.0) / 12.0);
            }
            TONE => {
                // Map 0-1 to mod_amount (FM brightness)
                self.mod_amount = value.clamp(0.0, 1.0) * MAX_MOD_AMOUNT;
            }
            DRIVE => self.drive = value.clamp(0.0, 10.0),
            "base_freq" | "freq" => self.base_freq = value.clamp(40.0, 4000.0),
            "mod_ratio" | "ratio" => self.mod_ratio = value.clamp(0.5, 16.0),
            "mod_amount" | "amount" => self.set_authored_mod_amount(value, None),
            "feedback" | "fb" => self.feedback = value.clamp(0.0, 1.0),
            _ => {}
        }
    }

    pub fn engine_type(&self) -> u8 {
        8
    } // new engine type id
}
