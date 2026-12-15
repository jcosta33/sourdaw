//! Snare articulations with separate models for wire bristles and a stick on the rim.

use super::lfsr::Lfsr31;
use crate::params::{DECAY, DRIVE, TONE, TUNE};
use crate::primitives::one_pole::pole_from_ms;
use crate::toaster::voice::ExpDecayEnv;
use std::f32::consts::TAU;

/// Two one-pole low passes form a broad band without adding a resonant whistle.
#[derive(Default)]
struct NoiseBand {
    upper: f32,
    lower: f32,
    upper_step: f32,
    lower_step: f32,
}

impl NoiseBand {
    fn set_band(&mut self, low_hz: f32, high_hz: f32, sample_rate: f32) {
        *self = Self {
            upper_step: 1.0 - (-TAU * high_hz.min(sample_rate * 0.45) / sample_rate).exp(),
            lower_step: 1.0 - (-TAU * low_hz / sample_rate).exp(),
            ..Self::default()
        };
    }

    fn tick(&mut self, noise: f32) -> f32 {
        self.upper += self.upper_step * (noise - self.upper);
        self.lower += self.lower_step * (self.upper - self.lower);
        self.upper - self.lower
    }
}

/// A struck mode rings freely from its initial displacement.
#[derive(Default)]
struct StruckMode {
    displacement: f32,
    quadrature: f32,
    cosine: f32,
    sine: f32,
}

impl StruckMode {
    fn excite(&mut self, level: f32, hz: f32, damping_ms: f32, sample_rate: f32) {
        let (sine, cosine) = (TAU * hz.min(sample_rate * 0.45) / sample_rate).sin_cos();
        let pole = pole_from_ms(damping_ms, sample_rate);
        *self = Self {
            displacement: 0.0,
            quadrature: level,
            cosine: cosine * pole,
            sine: sine * pole,
        };
    }

    fn tick(&mut self) -> f32 {
        let displacement = self.cosine * self.displacement + self.sine * self.quadrature;
        self.quadrature = self.cosine * self.quadrature - self.sine * self.displacement;
        self.displacement = displacement;
        displacement
    }
}

struct ArticulationControls {
    tune: f32,
    tone: f32,
    decay: f32,
    drive: f32,
}

impl Default for ArticulationControls {
    fn default() -> Self {
        Self {
            tune: 0.0,
            tone: 0.5,
            decay: 0.5,
            drive: 0.0,
        }
    }
}

impl ArticulationControls {
    fn set(&mut self, name: &str, value: f32) {
        match name {
            TUNE => self.tune = value.clamp(-24.0, 24.0),
            TONE => self.tone = value.clamp(0.0, 1.0),
            DECAY => self.decay = value.clamp(0.0, 1.0),
            DRIVE => self.drive = value.clamp(0.0, 10.0),
            _ => {}
        }
    }

    fn apply_drive(&self, sample: f32) -> f32 {
        sample / (1.0 + self.drive * sample.abs())
    }

    fn pitch_ratio(&self) -> f32 {
        (self.tune / 12.0).exp2()
    }
}

pub struct BrushEngine {
    controls: ArticulationControls,
    noise: Lfsr31,
    bristles: NoiseBand,
    snare_wires: NoiseBand,
    head: StruckMode,
    contact: ExpDecayEnv,
    sweep: ExpDecayEnv,
    wire_tail: ExpDecayEnv,
    sweep_rise: f32,
    sweep_rise_pole: f32,
}

impl BrushEngine {
    pub fn new() -> Self {
        Self {
            controls: ArticulationControls::default(),
            noise: Lfsr31::new(0x1357_2468),
            bristles: NoiseBand::default(),
            snare_wires: NoiseBand::default(),
            head: StruckMode::default(),
            contact: ExpDecayEnv::default(),
            sweep: ExpDecayEnv::default(),
            wire_tail: ExpDecayEnv::default(),
            sweep_rise: 1.0,
            sweep_rise_pole: 0.0,
        }
    }

    pub fn trigger(&mut self, velocity: f32, level: f32, sample_rate: f32) {
        let tone = self.controls.tone;
        let decay = self.controls.decay;
        self.bristles.set_band(
            700.0 + 650.0 * tone,
            3300.0 + 4600.0 * tone + 1800.0 * velocity,
            sample_rate,
        );
        self.snare_wires.set_band(260.0, 1550.0, sample_rate);
        self.head.excite(
            level * 0.032,
            175.0 * self.controls.pitch_ratio(),
            8.0 + 13.0 * decay,
            sample_rate,
        );

        // A tap brings the wires into contact before the fuller sweep across the head.
        self.contact
            .trigger(level * (0.10 + 0.21 * velocity), 0.005, sample_rate);
        self.sweep
            .trigger(level * 0.49, 0.038 + 0.078 * decay, sample_rate);
        self.wire_tail
            .trigger(level * 0.10, 0.021 + 0.045 * decay, sample_rate);
        self.sweep_rise = 1.0;
        self.sweep_rise_pole = pole_from_ms(35.0 - 13.0 * velocity, sample_rate);
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        self.controls.set(name, value);
    }

    pub fn tick(&mut self) -> f32 {
        if !self.is_active() {
            return 0.0;
        }
        let noise = self.noise.step();
        self.sweep_rise *= self.sweep_rise_pole;
        let brush_pressure = self.contact.tick() + self.sweep.tick() * (1.0 - self.sweep_rise);
        let sample = self.bristles.tick(noise) * brush_pressure
            + self.snare_wires.tick(noise) * self.wire_tail.tick()
            + self.head.tick();
        self.controls.apply_drive(sample)
    }

    pub fn is_active(&self) -> bool {
        self.sweep.is_active()
    }
}

pub struct CrossStickEngine {
    controls: ArticulationControls,
    noise: Lfsr31,
    contact_band: NoiseBand,
    contact: ExpDecayEnv,
    body_life: ExpDecayEnv,
    rim: StruckMode,
    stick: StruckMode,
}

impl CrossStickEngine {
    pub fn new() -> Self {
        Self {
            controls: ArticulationControls::default(),
            noise: Lfsr31::new(0x17ab_ee23),
            contact_band: NoiseBand::default(),
            contact: ExpDecayEnv::default(),
            body_life: ExpDecayEnv::default(),
            rim: StruckMode::default(),
            stick: StruckMode::default(),
        }
    }

    pub fn trigger(&mut self, velocity: f32, level: f32, sample_rate: f32) {
        let pitch = self.controls.pitch_ratio();
        let damping_ms = 5.0 + 12.0 * self.controls.decay;
        let tone = self.controls.tone;
        self.contact_band.set_band(
            1650.0,
            3900.0 + 2800.0 * tone + 1600.0 * velocity,
            sample_rate,
        );
        self.contact
            .trigger(level * (0.11 + 0.19 * velocity), 0.0012, sample_rate);

        // The hand damps the head. The stick and rim carry the remaining short,
        // inharmonic body after the initial contact.
        self.rim
            .excite(level * 0.24, 920.0 * pitch, damping_ms, sample_rate);
        self.stick.excite(
            level * (0.06 + 0.10 * tone),
            2470.0 * pitch,
            damping_ms * 0.57,
            sample_rate,
        );
        self.body_life
            .trigger(level, damping_ms * 0.001, sample_rate);
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        self.controls.set(name, value);
    }

    pub fn tick(&mut self) -> f32 {
        if !self.is_active() {
            return 0.0;
        }
        self.body_life.tick();
        let sample = self.contact_band.tick(self.noise.step()) * self.contact.tick()
            + self.rim.tick()
            + self.stick.tick();
        self.controls.apply_drive(sample)
    }

    pub fn is_active(&self) -> bool {
        self.body_life.is_active()
    }
}
