//! Two sine operators with a swept carrier and a short FM transient.

use crate::params::{DECAY, TONE, TUNE};
use core::f32::consts::TAU;

const BODY_HZ: f32 = 54.0;
const SWEEP_RATIO: f32 = 2.8;
const MOD_RATIO: f32 = 3.5;
const MAX_MOD_INDEX: f32 = 2.4;
const MAX_BAND_STEP: f32 = 0.45; // cycles per sample
const PEAK_LEVEL: f32 = 0.68;
const SILENCE: f32 = 1e-4;

pub struct FmKickEngine {
    tune_ratio: f32,
    decay_s: f32,
    mod_index: f32,
    carrier_phase: f32,
    mod_phase: f32,
    body_step: f32,
    pitch_env: f32,
    pitch_decay: f32,
    attack_env: f32,
    attack_decay: f32,
    amp_env: f32,
    amp_decay: f32,
    mod_env: f32,
    mod_decay: f32,
    release_decay: f32,
}

impl Default for FmKickEngine {
    fn default() -> Self {
        Self {
            tune_ratio: 1.0,
            decay_s: 0.12,
            mod_index: MAX_MOD_INDEX * 0.5,
            carrier_phase: 0.0,
            mod_phase: 0.0,
            body_step: 0.0,
            pitch_env: 0.0,
            pitch_decay: 0.0,
            attack_env: 0.0,
            attack_decay: 0.0,
            amp_env: 0.0,
            amp_decay: 0.0,
            mod_env: 0.0,
            mod_decay: 0.0,
            release_decay: 0.0,
        }
    }
}

impl FmKickEngine {
    pub fn set_param(&mut self, name: &str, value: f32) {
        match name {
            TUNE => self.tune_ratio = 2.0_f32.powf(value / 12.0),
            DECAY => self.decay_s = 0.024 + value * 0.192,
            TONE => self.mod_index = value * MAX_MOD_INDEX,
            "mod_amount" => self.set_authored_mod_amount(value, None),
            _ => {}
        }
    }

    pub(super) fn set_authored_mod_amount(&mut self, amount: f32, tone: Option<f32>) {
        let anchor = amount.clamp(0.0, MAX_MOD_INDEX);
        self.mod_index = match tone {
            Some(tone) if tone < 0.5 => anchor * (tone.max(0.0) * 2.0),
            Some(tone) if tone > 0.5 => {
                let blend = tone.min(1.0) * 2.0 - 1.0;
                anchor * (1.0 - blend) + MAX_MOD_INDEX * blend
            }
            _ => anchor,
        };
    }

    pub fn trigger(&mut self, level: f32, sample_rate: f32) {
        let coefficient = |seconds: f32| (-1.0_f32 / (seconds * sample_rate)).exp();
        self.carrier_phase = 0.0;
        self.mod_phase = 0.0;
        self.body_step = (BODY_HZ * self.tune_ratio / sample_rate).min(MAX_BAND_STEP);
        // Preserve the body pitch and use the remaining bandwidth for the attack.
        let sweep_ratio = SWEEP_RATIO.min(MAX_BAND_STEP / self.body_step);
        let swept_step = self.body_step * sweep_ratio;
        let modulator_step = swept_step * MOD_RATIO;
        // The upper FM band is approximately carrier + (index + 1) * modulator.
        let max_mod_index = ((MAX_BAND_STEP - swept_step) / modulator_step - 1.0).max(0.0);
        self.pitch_env = sweep_ratio - 1.0;
        self.pitch_decay = coefficient(0.010);
        self.attack_env = 1.0;
        self.attack_decay = coefficient(0.00065);
        self.amp_env = PEAK_LEVEL * level;
        self.amp_decay = coefficient(self.decay_s);
        self.mod_env = self.mod_index.min(max_mod_index);
        self.mod_decay = coefficient(0.035);
        self.release_decay = coefficient(0.005);
    }

    pub fn release(&mut self) {
        self.amp_decay = self.amp_decay.min(self.release_decay);
    }

    pub fn is_active(&self) -> bool {
        self.amp_env > SILENCE
    }

    #[inline]
    pub fn tick(&mut self) -> f32 {
        if !self.is_active() {
            return 0.0;
        }

        // Sinusoidal FM in its phase-modulation form. Accumulating oscillator
        // phases through the pitch sweep preserves continuity.
        let phase_offset = self.mod_env * (TAU * self.mod_phase).sin();
        let carrier = (TAU * self.carrier_phase + phase_offset).sin();
        let output = carrier * (1.0 - self.attack_env) * (self.amp_env - SILENCE);

        let carrier_step = self.body_step * (1.0 + self.pitch_env);
        self.carrier_phase = (self.carrier_phase + carrier_step).fract();
        self.mod_phase = (self.mod_phase + carrier_step * MOD_RATIO).fract();
        self.pitch_env *= self.pitch_decay;
        self.attack_env *= self.attack_decay;
        self.amp_env *= self.amp_decay;
        self.mod_env *= self.mod_decay;
        output
    }
}
