//! Contact and bead models used by explicitly authored hand-percussion pads.

use super::{lfsr::Lfsr31, perc::PercEngine};
use crate::params::{DECAY, DRIVE, TONE, TUNE};
use crate::primitives::{flush_denormal, pole_from_ms};
use std::f32::consts::PI;

const NOISE_SEED: u32 = 0x27B1_A85D;

/// Stable values in a kit's optional numeric `hand_percussion_articulation` pad parameter.
#[derive(Clone, Copy)]
pub enum HandPercussionArticulation {
    Legacy,
    Guiro,
    Shekere,
    Cabasa,
    Shaker,
}

impl HandPercussionArticulation {
    pub(crate) fn from_pad_value(value: f32) -> Self {
        match value {
            1.0 => Self::Guiro,
            2.0 => Self::Shekere,
            3.0 => Self::Cabasa,
            4.0 => Self::Shaker,
            _ => Self::Legacy,
        }
    }

    fn profile(self) -> Option<&'static Profile> {
        match self {
            Self::Legacy => None,
            Self::Guiro => Some(&GUIRO),
            Self::Shekere => Some(&SHEKERE),
            Self::Cabasa => Some(&CABASA),
            Self::Shaker => Some(&SHAKER),
        }
    }
}

pub struct ShakerEngine {
    legacy: PercEngine,
    controls: Controls,
    strike: Option<Strike>,
}

impl ShakerEngine {
    pub fn new(sample_rate: f32) -> Self {
        let mut legacy = PercEngine::new(sample_rate);
        legacy.set_param("type", 2.0);
        Self {
            legacy,
            controls: Controls {
                tune: 0.0,
                decay: 0.5,
                tone: 0.5,
                drive: 0.0,
            },
            strike: None,
        }
    }

    pub fn trigger(&mut self, level: f32, sample_rate: f32) {
        self.strike = None;
        self.legacy.trigger(level, sample_rate);
    }

    pub fn trigger_pad(
        &mut self,
        articulation: HandPercussionArticulation,
        velocity: f32,
        level: f32,
        sample_rate: f32,
    ) {
        if let Some(profile) = articulation.profile() {
            self.strike = Some(Strike::new(
                profile,
                &self.controls,
                velocity,
                level,
                sample_rate,
            ));
        } else {
            self.trigger(level, sample_rate);
        }
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        self.legacy.set_param(name, value);
        match name {
            TUNE => self.controls.tune = value.clamp(-24.0, 24.0),
            TONE => self.controls.tone = value.clamp(0.0, 1.0),
            DECAY => self.controls.decay = value.clamp(0.0, 1.0),
            DRIVE => self.controls.drive = value.clamp(0.0, 10.0),
            _ => {}
        }
    }

    pub fn reset_base_freq(&mut self) {
        self.legacy.reset_base_freq();
    }

    pub fn release(&mut self) {
        self.legacy.release();
    }

    pub fn tick(&mut self, sample_rate: f32) -> f32 {
        match &mut self.strike {
            Some(strike) => strike.tick(),
            None => self.legacy.tick(sample_rate),
        }
    }

    pub fn is_active(&self) -> bool {
        match &self.strike {
            Some(strike) => strike.is_active(),
            None => self.legacy.is_active(),
        }
    }
}

struct Controls {
    tune: f32,
    decay: f32,
    tone: f32,
    drive: f32,
}

enum Motion {
    Contacts {
        contacts: &'static [(f32, f32)],
        decay_ms: f32,
    },
    Shake,
}

struct Profile {
    motion: Motion,
    duration_ms: f32,
    bands: [(f32, f32); 2], // (center frequency in Hz, Q)
    bright_mix: f32,
    gain: f32,
}

// Each contact is (fraction of the stroke, strength). The ridges speed up
// during a guiro pull, the gourd's loose net falls in groups, and the cabasa's
// shorter turning motion drags denser rows of smaller beads across metal.
const GUIRO: Profile = Profile {
    motion: Motion::Contacts {
        contacts: &[
            (0.00, 0.62),
            (0.15, 0.82),
            (0.28, 0.95),
            (0.40, 1.0),
            (0.51, 0.86),
            (0.61, 0.82),
            (0.70, 0.68),
            (0.78, 0.60),
            (0.85, 0.46),
            (0.91, 0.28),
        ],
        decay_ms: 2.9,
    },
    duration_ms: 109.0,
    bands: [(1470.0, 1.35), (3060.0, 1.5)],
    bright_mix: 0.29,
    gain: 0.36,
};

const SHEKERE: Profile = Profile {
    motion: Motion::Contacts {
        contacts: &[
            (0.06, 0.71),
            (0.08, 0.89),
            (0.12, 1.0),
            (0.16, 0.63),
            (0.22, 0.39),
            (0.41, 0.53),
            (0.44, 0.90),
            (0.50, 0.71),
            (0.55, 0.42),
            (0.61, 0.31),
            (0.78, 0.37),
            (0.84, 0.44),
            (0.90, 0.20),
        ],
        decay_ms: 4.6,
    },
    duration_ms: 127.0,
    bands: [(525.0, 5.5), (1750.0, 2.6)],
    bright_mix: 0.20,
    gain: 0.86,
};

const CABASA: Profile = Profile {
    motion: Motion::Contacts {
        contacts: &[
            (0.00, 0.44),
            (0.05, 0.56),
            (0.09, 0.66),
            (0.14, 0.76),
            (0.18, 0.92),
            (0.24, 0.97),
            (0.28, 1.0),
            (0.33, 0.90),
            (0.37, 0.95),
            (0.43, 0.80),
            (0.47, 0.85),
            (0.52, 0.77),
            (0.57, 0.75),
            (0.63, 0.65),
            (0.68, 0.62),
            (0.74, 0.54),
            (0.80, 0.47),
            (0.85, 0.42),
            (0.91, 0.30),
            (0.96, 0.22),
        ],
        decay_ms: 1.4,
    },
    duration_ms: 64.0,
    bands: [(3250.0, 1.9), (6550.0, 3.0)],
    bright_mix: 0.64,
    gain: 0.33,
};

const SHAKER: Profile = Profile {
    motion: Motion::Shake,
    duration_ms: 81.0,
    bands: [(3950.0, 1.3), (8250.0, 1.05)],
    bright_mix: 0.70,
    gain: 0.26,
};

struct Strike {
    profile: &'static Profile,
    frame: u32,
    phase_step: f32,
    end_frame: u32,
    next_contact: usize,
    contact: f32,
    contact_pole: f32,
    noise: Lfsr31,
    filters: [Bandpass; 2],
    bright_mix: f32,
    gain: f32,
    drive: f32,
}

impl Strike {
    fn new(
        profile: &'static Profile,
        controls: &Controls,
        velocity: f32,
        level: f32,
        sample_rate: f32,
    ) -> Self {
        let duration_ms =
            profile.duration_ms * (0.65 + 0.70 * controls.decay) * (0.90 + 0.18 * velocity);
        let duration_frames = duration_ms * sample_rate / 1000.0;
        let (contact_pole, tail_ms) = match profile.motion {
            Motion::Contacts { decay_ms, .. } => {
                (pole_from_ms(decay_ms, sample_rate), 9.0 * decay_ms)
            }
            Motion::Shake => (0.0, 3.0),
        };
        let pitch = 2.0f32.powf(controls.tune / 12.0) * (0.8 + 0.4 * controls.tone);
        Self {
            profile,
            frame: 0,
            phase_step: duration_frames.recip(),
            end_frame: (duration_frames + tail_ms * sample_rate / 1000.0).ceil() as u32,
            next_contact: 0,
            contact: 0.0,
            contact_pole,
            noise: Lfsr31::new(NOISE_SEED),
            filters: profile
                .bands
                .map(|(freq, q)| Bandpass::new(freq * pitch, q, sample_rate)),
            bright_mix: (profile.bright_mix
                + 0.19 * (velocity - 0.5)
                + 0.24 * (controls.tone - 0.5))
                .clamp(0.0, 1.0),
            // Fixed-Hz bands admit less white-noise power as the sample rate rises.
            gain: level * profile.gain * (sample_rate / 48000.0).sqrt(),
            drive: controls.drive,
        }
    }

    fn is_active(&self) -> bool {
        self.gain > 0.0 && self.frame < self.end_frame
    }

    fn tick(&mut self) -> f32 {
        if !self.is_active() {
            return 0.0;
        }

        let phase = self.frame as f32 * self.phase_step;
        let envelope = match self.profile.motion {
            Motion::Contacts { contacts, .. } => self.contacts(contacts, phase),
            Motion::Shake => shake_envelope(phase),
        };
        self.frame += 1;
        let excitation = self.noise.step() * envelope;
        let body = self.filters[0].tick(excitation);
        let edge = self.filters[1].tick(excitation);
        let sample = (1.0 - self.bright_mix) * body + self.bright_mix * edge;
        let driven = self.drive * sample;
        self.gain * (sample + driven) / (1.0 + driven.abs())
    }

    fn contacts(&mut self, contacts: &[(f32, f32)], phase: f32) -> f32 {
        if let Some(&(position, strength)) = contacts.get(self.next_contact) {
            if phase >= position {
                self.contact = strength;
                self.next_contact += 1;
            }
        }
        let envelope = self.contact;
        self.contact *= self.contact_pole;
        envelope
    }
}

fn shake_envelope(phase: f32) -> f32 {
    // A forward sweep of loose grains and a lighter rebound on the return.
    fn sweep(phase: f32, center: f32, radius: f32) -> f32 {
        let x = (phase - center) / radius;
        let arc = (1.0 - x * x).max(0.0);
        arc * arc
    }
    sweep(phase, 0.26, 0.26) + 0.39 * sweep(phase, 0.66, 0.29)
}

struct Bandpass {
    a1: f32,
    a2: f32,
    a3: f32,
    damping: f32,
    first: f32,
    second: f32,
}

impl Bandpass {
    fn new(frequency: f32, q: f32, sample_rate: f32) -> Self {
        let g = (PI * frequency.min(0.42 * sample_rate) / sample_rate).tan();
        let damping = q.recip();
        let a1 = (1.0 + g * (g + damping)).recip();
        Self {
            a1,
            a2: g * a1,
            a3: g * g * a1,
            damping,
            first: 0.0,
            second: 0.0,
        }
    }

    fn tick(&mut self, input: f32) -> f32 {
        let high = input - self.second;
        let band = self.a1 * self.first + self.a2 * high;
        let low = self.second + self.a2 * self.first + self.a3 * high;
        self.first = flush_denormal(2.0 * band - self.first);
        self.second = flush_denormal(2.0 * low - self.second);
        self.damping * band
    }
}
