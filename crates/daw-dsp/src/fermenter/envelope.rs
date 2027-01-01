/// ADSR envelope generator with exponential curves.
/// All times in seconds. Sustain is a level (0.0–1.0).
#[derive(Clone)]
pub struct Envelope {
    state: EnvState,
    level: f32,
    attack_coeff: f32,
    decay_coeff: f32,
    release_coeff: f32,
    sustain_level: f32,
    sample_rate: f32,
}

/// The four settings of an [`Envelope`]: times in seconds, sustain a level.
#[derive(Clone, Copy)]
pub struct AdsrTimes {
    pub attack: f32,
    pub decay: f32,
    pub sustain: f32,
    pub release: f32,
}

#[derive(Clone, Copy, PartialEq)]
enum EnvState {
    Idle,
    Attack,
    Decay,
    Sustain,
    Release,
}

impl Envelope {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            state: EnvState::Idle,
            level: 0.0,
            attack_coeff: time_to_coeff(0.01, sample_rate),
            decay_coeff: time_to_coeff(0.2, sample_rate),
            release_coeff: time_to_coeff(0.3, sample_rate),
            sustain_level: 0.7,
            sample_rate,
        }
    }

    pub fn set_params(&mut self, attack: f32, decay: f32, sustain: f32, release: f32) {
        self.attack_coeff = time_to_coeff(attack.max(0.001), self.sample_rate);
        self.decay_coeff = time_to_coeff(decay.max(0.001), self.sample_rate);
        self.sustain_level = sustain.clamp(0.0, 1.0);
        self.release_coeff = time_to_coeff(release.max(0.001), self.sample_rate);
    }

    pub fn note_on(&mut self) {
        self.state = EnvState::Attack;
    }

    pub fn note_off(&mut self) {
        if self.state != EnvState::Idle {
            self.state = EnvState::Release;
        }
    }

    pub fn is_active(&self) -> bool {
        self.state != EnvState::Idle
    }

    pub fn get_level(&self) -> f32 {
        self.level
    }

    #[inline]
    pub fn tick(&mut self) -> f32 {
        match self.state {
            EnvState::Idle => 0.0,
            EnvState::Attack => {
                self.level += self.attack_coeff * (1.0 - self.level);
                if self.level >= 0.999 {
                    self.level = 1.0;
                    self.state = EnvState::Decay;
                }
                self.level
            }
            EnvState::Decay => {
                self.level += self.decay_coeff * (self.sustain_level - self.level);
                if (self.level - self.sustain_level).abs() < 0.001 {
                    self.level = self.sustain_level;
                    self.state = EnvState::Sustain;
                }
                self.level
            }
            EnvState::Sustain => self.sustain_level,
            EnvState::Release => {
                self.level += self.release_coeff * (0.0 - self.level);
                // The Levain release envelope idles at this same -100 dBFS
                // floor: far below audibility, unlike the old -160 dB tail.
                if self.level < 1e-5 {
                    self.level = 0.0;
                    self.state = EnvState::Idle;
                }
                self.level
            }
        }
    }

    pub fn reset(&mut self) {
        self.state = EnvState::Idle;
        self.level = 0.0;
    }
}

/// Convert a time constant in seconds to a one-pole coefficient.
/// The stage covers ~63.2% of the distance to its target in the given time,
/// and ~99.3% in five times it.
#[inline]
fn time_to_coeff(time_s: f32, sample_rate: f32) -> f32 {
    let samples = time_s * sample_rate;
    if samples < 1.0 {
        return 1.0;
    }
    1.0 - crate::primitives::pole_from_samples(samples)
}

#[cfg(test)]
mod tests {
    use super::time_to_coeff;

    /// Under one sample the envelope stage completes in a single tick (1.0);
    /// otherwise it is the complement of the pole, `1 - e^(-1/samples)`.
    #[test]
    fn stage_time_under_one_sample_is_instant_and_otherwise_the_pole_complement() {
        assert_eq!(time_to_coeff(0.0, 48_000.0), 1.0);
        assert_eq!(time_to_coeff(-1.0, 48_000.0), 1.0);
        assert_eq!(time_to_coeff(1.0e-5, 48_000.0), 1.0);
        assert_eq!(time_to_coeff(0.001, 48_000.0).to_bits(), 0x3ca8_e6c0);
    }

    #[test]
    fn time_to_coeff_is_one_time_constant_not_a_99_3_percent_settle_time() {
        let sample_rate = 48_000.0_f32;
        let time_s = 0.01_f32;
        let coeff = super::time_to_coeff(time_s, sample_rate);
        let one_time_constant = (time_s * sample_rate) as usize;

        let mut level = 0.0_f32;
        for _ in 0..one_time_constant {
            level += coeff * (1.0 - level);
        }
        let expected_at_one = 1.0 - (-1.0_f32).exp();
        assert!(
            (level - expected_at_one).abs() < 1.0e-3,
            "one time constant reached {level}, expected {expected_at_one}"
        );

        for _ in 0..one_time_constant * 4 {
            level += coeff * (1.0 - level);
        }
        let expected_at_five = 1.0 - (-5.0_f32).exp();
        assert!(
            (level - expected_at_five).abs() < 1.0e-3,
            "five time constants reached {level}, expected {expected_at_five}"
        );
    }

    #[test]
    fn release_ends_below_audibility_without_shortening_the_audible_tail() {
        for (sample_rate, release) in [(48_000.0_f32, 0.3_f32), (96_000.0, 4.0)] {
            let mut env = super::Envelope::new(sample_rate);
            env.set_params(0.001, 0.001, 1.0, release);
            env.note_on();
            for _ in 0..(sample_rate * 0.05) as usize {
                env.tick();
            }
            env.note_off();

            let release_samples = release * sample_rate;
            for _ in 0..(release_samples * 4.0) as usize {
                env.tick();
            }
            assert!(
                env.is_active(),
                "release ended within four time constants at {sample_rate} Hz / {release} s"
            );
            let expected = (-4.0_f32).exp();
            let actual = env.get_level();
            assert!(
                (actual - expected).abs() < expected * 0.05,
                "audible tail at four time constants was {actual}, expected {expected} \
                 at {sample_rate} Hz / {release} s"
            );

            let limit = (release_samples * 12.0) as usize;
            let mut elapsed = 0_usize;
            let mut last_level = env.get_level();
            while env.is_active() && elapsed < limit {
                last_level = env.get_level();
                env.tick();
                elapsed += 1;
            }
            assert!(
                !env.is_active(),
                "release still active after {limit} samples at {sample_rate} Hz / {release} s"
            );
            assert_eq!(env.get_level(), 0.0);
            assert!(
                last_level < 1.0e-4,
                "release ended at {last_level}, not below an inaudible level"
            );
        }
    }
}
