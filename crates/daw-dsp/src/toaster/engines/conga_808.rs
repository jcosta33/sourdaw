//! 808 conga voices with a falling pitch at the stroke and a shorter upper membrane mode.

use std::f32::consts::{LN_10, TAU};

use crate::params::{DECAY, TONE, TUNE};
use crate::toaster::voice::ExpDecayEnv;

#[derive(Clone, Copy)]
pub(super) enum CongaVariant {
    Low,
    High,
}

#[derive(Default)]
struct MembraneMode {
    phase: f32,
    increment: f32,
    envelope: ExpDecayEnv,
}

impl MembraneMode {
    fn strike(&mut self, frequency: f32, level: f32, decay: f32, sample_rate: f32) {
        self.phase = 0.0;
        self.increment = (frequency / sample_rate).min(0.4);
        self.envelope.trigger(level, decay, sample_rate);
    }

    #[inline]
    fn tick(&mut self, pitch: f32) -> f32 {
        let signal = (self.phase * TAU).sin() * self.envelope.tick();
        self.phase += self.increment * pitch;
        if self.phase >= 1.0 {
            self.phase -= 1.0;
        }
        signal
    }
}

pub struct Conga808Engine {
    variant: CongaVariant,
    fundamental: MembraneMode,
    upper: MembraneMode,
    pitch_sweep: ExpDecayEnv,
    tune: f32,
    decay: f32,
    tone: f32,
}

impl Conga808Engine {
    pub(super) fn new(variant: CongaVariant) -> Self {
        Self {
            variant,
            fundamental: MembraneMode::default(),
            upper: MembraneMode::default(),
            pitch_sweep: ExpDecayEnv::default(),
            tune: 0.0,
            decay: 0.5,
            tone: 0.5,
        }
    }

    pub(super) fn variant(&self) -> CongaVariant {
        self.variant
    }

    pub(super) fn trigger(&mut self, velocity: f32, sample_rate: f32) {
        // Roland service-note pitches and nominal ring times. The model
        // measures ring time at one tenth of the initial amplitude.
        let (pitch, ring_seconds) = match self.variant {
            CongaVariant::Low => (185.0, 0.180),
            CongaVariant::High => (400.0, 0.080),
        };
        let frequency = pitch * (self.tune / 12.0).exp2();
        let decay = ring_seconds * (0.5 + self.decay) / LN_10;
        let level = 0.32 * velocity;
        self.fundamental
            .strike(frequency, level, decay, sample_rate);
        self.upper.strike(
            frequency * 1.59,
            level * (0.18 + 0.42 * self.tone),
            decay * 0.27,
            sample_rate,
        );
        self.pitch_sweep.trigger(0.15, 0.003, sample_rate);
    }

    #[inline]
    pub(super) fn tick(&mut self) -> f32 {
        if !self.is_active() {
            return 0.0;
        }
        let pitch = 1.0
            + if self.pitch_sweep.is_active() {
                self.pitch_sweep.tick()
            } else {
                0.0
            };
        self.fundamental.tick(pitch) + self.upper.tick(pitch)
    }

    pub(super) fn is_active(&self) -> bool {
        self.fundamental.envelope.is_active()
    }

    pub(super) fn set_param(&mut self, name: &str, value: f32) {
        match name {
            TUNE => self.tune = value.clamp(-24.0, 24.0),
            DECAY => self.decay = value.clamp(0.0, 1.0),
            TONE => self.tone = value.clamp(0.0, 1.0),
            _ => {}
        }
    }
}
