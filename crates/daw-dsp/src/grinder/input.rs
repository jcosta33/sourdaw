//! Input conditioning: impedance, noise gate, calibration.

use super::dc_block::DcBlocker;
use crate::primitives::flush_denormal;

use crate::primitives::{db_to_linear, pole_from_ms};

#[derive(Clone, Copy)]
enum InputMode {
    Instrument,
    Line,
    Reamp,
}

impl InputMode {
    fn from_index(index: u32) -> Self {
        match index {
            1 => Self::Line,
            2 => Self::Reamp,
            _ => Self::Instrument,
        }
    }
}

/// Noise gate with attack/release envelope.
pub struct NoiseGate {
    threshold_linear: f32,
    detector_attack_coeff: f32,
    detector_release_coeff: f32,
    gain_attack_coeff: f32,
    gain_release_coeff: f32,
    hysteresis_linear: f32,
    floor_gain: f32,
    envelope: f32,
    gate_gain: f32,
    is_open: bool,
    hold_samples: u32,
    hold_counter: u32,
    enabled: bool,
    sample_rate: f32,
}

#[cfg(test)]
mod restore_default_tests {
    use super::NoiseGate;

    #[test]
    fn restores_gate_timing_without_touching_history() {
        let original = NoiseGate::new(48_000.0);
        let mut gate = NoiseGate::new(48_000.0);
        gate.set_param("gateEnabled", 1.0);
        gate.process_sample(0.4);
        let history = (
            gate.envelope,
            gate.gate_gain,
            gate.is_open,
            gate.hold_counter,
            gate.enabled,
        );
        gate.set_param("gateAttack", 2.0);
        gate.set_param("gateRelease", 120.0);
        assert_ne!(gate.detector_attack_coeff, original.detector_attack_coeff);
        assert_ne!(gate.gain_attack_coeff, original.gain_attack_coeff);
        assert_ne!(gate.detector_release_coeff, original.detector_release_coeff);
        assert_ne!(gate.gain_release_coeff, original.gain_release_coeff);
        assert!(gate.restore_parameter_default("gateAttack"));
        assert!(gate.restore_parameter_default("gateRelease"));
        assert_eq!(gate.detector_attack_coeff, original.detector_attack_coeff);
        assert_eq!(gate.gain_attack_coeff, original.gain_attack_coeff);
        assert_eq!(gate.detector_release_coeff, original.detector_release_coeff);
        assert_eq!(gate.gain_release_coeff, original.gain_release_coeff);
        assert_eq!(
            (
                gate.envelope,
                gate.gate_gain,
                gate.is_open,
                gate.hold_counter,
                gate.enabled
            ),
            history
        );
    }
}

impl NoiseGate {
    const DEFAULT_DETECTOR_ATTACK_MS: f32 = 0.5;
    const DEFAULT_DETECTOR_RELEASE_MS: f32 = 50.0;
    const DEFAULT_GAIN_ATTACK_MS: f32 = 0.5;
    const DEFAULT_GAIN_RELEASE_MS: f32 = 90.0;
    pub fn new(sample_rate: f32) -> Self {
        Self {
            threshold_linear: db_to_linear(-60.0),
            detector_attack_coeff: Self::time_to_coeff(
                Self::DEFAULT_DETECTOR_ATTACK_MS,
                sample_rate,
            ),
            detector_release_coeff: Self::time_to_coeff(
                Self::DEFAULT_DETECTOR_RELEASE_MS,
                sample_rate,
            ),
            gain_attack_coeff: Self::time_to_coeff(Self::DEFAULT_GAIN_ATTACK_MS, sample_rate),
            gain_release_coeff: Self::time_to_coeff(Self::DEFAULT_GAIN_RELEASE_MS, sample_rate),
            hysteresis_linear: db_to_linear(2.0) - 1.0,
            floor_gain: db_to_linear(-72.0),
            envelope: 0.0,
            gate_gain: 1.0,
            is_open: true,
            hold_samples: (sample_rate * 0.020) as u32,
            hold_counter: 0,
            enabled: false,
            sample_rate,
        }
    }

    fn time_to_coeff(ms: f32, sample_rate: f32) -> f32 {
        pole_from_ms(ms.max(0.01), sample_rate)
    }

    pub(super) fn restore_parameter_default(&mut self, name: &str) -> bool {
        match name {
            "gateAttack" => {
                self.detector_attack_coeff =
                    Self::time_to_coeff(Self::DEFAULT_DETECTOR_ATTACK_MS, self.sample_rate);
                self.gain_attack_coeff =
                    Self::time_to_coeff(Self::DEFAULT_GAIN_ATTACK_MS, self.sample_rate);
            }
            "gateRelease" => {
                self.detector_release_coeff =
                    Self::time_to_coeff(Self::DEFAULT_DETECTOR_RELEASE_MS, self.sample_rate);
                self.gain_release_coeff =
                    Self::time_to_coeff(Self::DEFAULT_GAIN_RELEASE_MS, self.sample_rate);
            }
            _ => return false,
        }
        true
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        match name {
            "gateEnabled" => {
                if !self.enabled && value > 0.5 {
                    // Let the detector acquire a sounding note before leaving bypass unity,
                    // including when enabling at a zero crossing.
                    self.hold_counter = self.hold_samples;
                }
                self.enabled = value > 0.5;
                if !self.enabled {
                    self.gate_gain = 1.0;
                    self.is_open = true;
                }
            }
            "gateThreshold" => self.threshold_linear = db_to_linear(value),
            "gateAttack" => {
                self.detector_attack_coeff =
                    Self::time_to_coeff((value * 0.5).max(0.1), self.sample_rate);
                self.gain_attack_coeff = Self::time_to_coeff(value.max(0.1), self.sample_rate);
            }
            "gateRelease" => {
                // The detector release decides when closing starts, not how fast: it sets how long
                // the envelope stays above the close threshold after a note stops, so a longer
                // release also rides out longer dips. It keeps its 0.6x so close-onset timing is
                // unchanged; the closing fade itself runs on gain_release_coeff.
                self.detector_release_coeff =
                    Self::time_to_coeff((value * 0.6).max(5.0), self.sample_rate);
                self.gain_release_coeff = Self::time_to_coeff(value.max(5.0), self.sample_rate);
            }
            _ => {}
        }
    }

    pub fn process_sample(&mut self, input: f32) -> f32 {
        // Leave invalid samples for the output-boundary scrub without poisoning recursive
        // detector/gain state. Resume the gate's timing when finite audio returns.
        if !input.is_finite() {
            return input;
        }

        // Envelope follower
        let abs_in = input.abs();
        if abs_in > self.envelope {
            self.envelope =
                flush_denormal(abs_in + self.detector_attack_coeff * (self.envelope - abs_in));
        } else {
            self.envelope =
                flush_denormal(abs_in + self.detector_release_coeff * (self.envelope - abs_in));
        }

        // Keep the detector ready while bypassed so enabling a quiet sustained note
        // does not start its acquisition from silence. Bypass still returns exact input bits.
        if !self.enabled {
            return input;
        }

        // Add a little hysteresis so the gate doesn't chatter on marginal notes.
        let open_threshold = self.threshold_linear * (1.0 + self.hysteresis_linear * 0.5);
        let close_threshold = self.threshold_linear * (1.0 - self.hysteresis_linear * 0.5);
        if self.envelope >= open_threshold {
            self.is_open = true;
            self.hold_counter = self.hold_samples;
        } else if self.envelope <= close_threshold {
            if self.hold_counter > 0 {
                self.hold_counter -= 1;
            } else {
                self.is_open = false;
            }
        }
        let target_gain = if self.is_open {
            1.0
        } else {
            let denom = (open_threshold - close_threshold).max(1.0e-6);
            let transition = ((self.envelope - close_threshold) / denom).clamp(0.0, 1.0);
            self.floor_gain + transition * (1.0 - self.floor_gain)
        };
        let coeff = if target_gain > self.gate_gain {
            self.gain_attack_coeff
        } else {
            self.gain_release_coeff
        };
        self.gate_gain = target_gain + coeff * (self.gate_gain - target_gain);

        input * self.gate_gain
    }

    pub fn reset(&mut self) {
        self.envelope = 0.0;
        self.gate_gain = if self.enabled { self.floor_gain } else { 1.0 };
        self.is_open = !self.enabled;
        self.hold_counter = 0;
    }

    pub fn gain(&self) -> f32 {
        self.gate_gain
    }

    pub fn envelope_db(&self) -> f32 {
        let safe = self.envelope.max(1.0e-6);
        20.0 * safe.log10()
    }
}

/// Input conditioning: impedance, gain, calibration.
pub struct InputConditioner {
    gain_linear: f32,
    impedance: f32,
    input_mode: InputMode,
    impedance_filter_state: f32,
    mode_tilt_state: f32,
    dc_block: DcBlocker,
    sample_rate: f32,
}

impl InputConditioner {
    pub fn new(sample_rate: f32) -> Self {
        Self {
            gain_linear: 1.0,
            impedance: 1000.0,
            input_mode: InputMode::Instrument,
            impedance_filter_state: 0.0,
            mode_tilt_state: 0.0,
            dc_block: DcBlocker::new(sample_rate),
            sample_rate,
        }
    }

    pub fn set_param(&mut self, name: &str, value: f32) {
        if !value.is_finite() {
            return;
        }
        match name {
            "inputGain" => self.gain_linear = db_to_linear(value),
            "inputImpedance" => self.impedance = value,
            "inputMode" => self.input_mode = InputMode::from_index(value.round().max(0.0) as u32),
            _ => {}
        }
    }

    pub fn process_sample(&mut self, input: f32) -> f32 {
        // Leave invalid samples for the output-boundary scrub without poisoning recursive
        // impedance/tilt filter state. Resume conditioning when finite audio returns.
        if !input.is_finite() {
            return input;
        }

        let (impedance_scale, mode_gain, low_mix, edge_mix) = match self.input_mode {
            InputMode::Instrument => (1.0, 1.06, 1.0, 1.14),
            InputMode::Line => (1.8, 0.82, 0.97, 0.90),
            InputMode::Reamp => (0.55, 0.90, 1.03, 0.78),
        };

        // Impedance loading effect: lower impedance = more HF rolloff (pickup loading)
        let impedance = (self.impedance * impedance_scale).clamp(10.0, 10_000.0);
        let impedance_norm = ((impedance.log10() - 1.0) / 3.0).clamp(0.0, 1.0);
        let load_freq = 4_000.0 + impedance_norm * 24_000.0;
        let dt = 1.0 / self.sample_rate;
        let coeff = (2.0 * std::f32::consts::PI * load_freq * dt).min(0.99);
        self.impedance_filter_state = flush_denormal(
            self.impedance_filter_state + coeff * (input - self.impedance_filter_state),
        );

        let tilt_cutoff_hz = match self.input_mode {
            InputMode::Instrument => 360.0,
            InputMode::Line => 320.0,
            InputMode::Reamp => 280.0,
        };
        let tilt_coeff = (2.0 * std::f32::consts::PI * tilt_cutoff_hz * dt).min(0.18);
        self.mode_tilt_state = flush_denormal(
            self.mode_tilt_state
                + tilt_coeff * (self.impedance_filter_state - self.mode_tilt_state),
        );
        let low = self.mode_tilt_state;
        let edge = self.impedance_filter_state - low;
        let conditioned = low * low_mix + edge * edge_mix;
        let conditioned = self.dc_block.process_sample(conditioned);

        conditioned * self.gain_linear * mode_gain
    }

    pub fn reset(&mut self) {
        self.impedance_filter_state = 0.0;
        self.mode_tilt_state = 0.0;
        self.dc_block.reset();
    }

    #[cfg(test)]
    pub(super) fn filter_states(&self) -> (f32, f32) {
        (self.impedance_filter_state, self.mode_tilt_state)
    }
}

#[cfg(test)]
mod tests {
    use super::{InputConditioner, NoiseGate};

    /// Zero and negative times clamp to 0.01 ms, the pole 0x3dff0173 at 48 kHz.
    #[test]
    fn gate_time_at_or_below_zero_clamps_to_the_ten_microsecond_pole() {
        assert_eq!(
            NoiseGate::time_to_coeff(0.0, 48_000.0).to_bits(),
            0x3dff_0173
        );
        assert_eq!(
            NoiseGate::time_to_coeff(-1.0, 48_000.0).to_bits(),
            0x3dff_0173
        );
        assert_eq!(
            NoiseGate::time_to_coeff(5.0, 48_000.0).to_bits(),
            0x3f7e_ef80
        );
    }

    fn conditioned_burst_metrics(input_mode: f32) -> (f32, f32, f32) {
        let sample_rate = 48_000.0;
        let mut conditioner = InputConditioner::new(sample_rate);
        conditioner.set_param("inputMode", input_mode);
        conditioner.set_param("inputGain", 0.0);
        conditioner.set_param("inputImpedance", 1_000.0);

        let total = 2048;
        let burst_len = 512;
        let mut peak = 0.0_f32;
        let mut edge_state = 0.0_f32;
        let mut edge_sum = 0.0_f32;
        let mut body_sum = 0.0_f32;
        let mut count = 0_usize;

        for n in 0..total {
            let input = if n < burst_len {
                let low =
                    ((n as f32 * 2.0 * std::f32::consts::PI * 120.0) / sample_rate).sin() * 0.22;
                let pick =
                    ((n as f32 * 2.0 * std::f32::consts::PI * 2_400.0) / sample_rate).sin() * 0.08;
                low + pick
            } else {
                0.0
            };
            let out = conditioner.process_sample(input);
            if n < 192 {
                peak = peak.max(out.abs());
            }
            edge_state += 0.12 * ((out.abs()) - edge_state);
            if (96..640).contains(&n) {
                edge_sum += edge_state;
                body_sum += out.abs();
                count += 1;
            }
        }

        (
            peak,
            edge_sum / count.max(1) as f32,
            body_sum / count.max(1) as f32,
        )
    }

    #[test]
    fn default_gate_is_transparent() {
        let mut gate = NoiseGate::new(48_000.0);
        let output = gate.process_sample(0.2);
        assert!(
            (output - 0.2).abs() < 1.0e-6,
            "default gate should not fade in the initial preset"
        );
    }

    #[test]
    fn enabled_gate_opens_for_sustained_pick_attack() {
        let mut gate = NoiseGate::new(48_000.0);
        gate.set_param("gateEnabled", 1.0);
        gate.set_param("gateThreshold", -50.0);
        gate.set_param("gateAttack", 1.0);
        gate.set_param("gateRelease", 100.0);

        let mut output = 0.0_f32;
        for _ in 0..512 {
            output = gate.process_sample(0.2);
        }

        assert!(
            output > 0.15,
            "gate should fully open on a healthy sustained note, got {output}"
        );
    }

    #[test]
    fn enabled_gate_can_close_to_a_real_noise_floor() {
        let mut gate = NoiseGate::new(48_000.0);
        gate.set_param("gateEnabled", 1.0);
        gate.set_param("gateThreshold", -45.0);
        gate.set_param("gateAttack", 1.0);
        gate.set_param("gateRelease", 40.0);

        for _ in 0..1024 {
            gate.process_sample(0.18);
        }

        // About 107 ms until closing starts, then the 40 ms release fade needs about 290 ms
        // to fall below -60 dB.
        for _ in 0..24_000 {
            gate.process_sample(0.0);
        }

        assert!(
            gate.gain() < 1.0e-3,
            "enabled gate should clamp to a deep closed gain, got {}",
            gate.gain()
        );
    }

    const FADE_SAMPLE_RATE: f32 = 48_000.0;

    #[test]
    fn enabling_gate_during_sustained_note_does_not_dip() {
        let mut worst_rms_dip = 0.0_f32;
        let mut worst_gain_dip = 0.0_f32;
        for (attack_ms, release_ms) in [(50.0, 5.0), (2.0, 120.0), (8.0, 60.0)] {
            for phase in 0..8 {
                let mut gate = NoiseGate::new(FADE_SAMPLE_RATE);
                gate.set_param("gateThreshold", -40.0);
                gate.set_param("gateAttack", attack_ms);
                gate.set_param("gateRelease", release_ms);
                let sine = |n: usize| {
                    let angle = n as f64 * 2.0 * std::f64::consts::PI * 110.0 / 48_000.0
                        + phase as f64 * std::f64::consts::PI / 4.0;
                    angle.sin() as f32 * 10.0_f32.powf(-14.0 / 20.0)
                };
                for n in 0..48_000 {
                    let input = sine(n);
                    assert_eq!(gate.process_sample(input), input);
                }
                gate.set_param("gateEnabled", 1.0);

                let mut lowest_gain = 1.0_f32;
                let mut lowest_rms_ratio = 1.0_f32;
                // Inspect every 1 ms window over 250 ms, including the initial zero crossing.
                // Whole-note RMS would hide a brief dip; instantaneous sine ratios are unstable.
                for window in 0..250 {
                    let mut input_energy = 0.0_f32;
                    let mut output_energy = 0.0_f32;
                    for sample in 0..48 {
                        let input = sine(48_000 + window * 48 + sample);
                        let output = gate.process_sample(input);
                        input_energy += input * input;
                        output_energy += output * output;
                        lowest_gain = lowest_gain.min(gate.gain());
                    }
                    lowest_rms_ratio = lowest_rms_ratio.min((output_energy / input_energy).sqrt());
                }
                let rms_dip_db = -20.0 * lowest_rms_ratio.log10();
                let gain_dip_db = -20.0 * lowest_gain.log10();
                eprintln!("attack {attack_ms}, release {release_ms}, phase {phase}: worst 1 ms RMS dip {rms_dip_db} dB, gain dip {gain_dip_db} dB");
                worst_rms_dip = worst_rms_dip.max(rms_dip_db);
                worst_gain_dip = worst_gain_dip.max(gain_dip_db);

                for _ in 0..96_000 {
                    gate.process_sample(0.0);
                }
                assert!(!gate.is_open, "silence must close the gate after enabling");
                assert!(gate.gain() < 0.001, "silence must reach the noise floor");
            }
        }
        assert!(
            worst_rms_dip < 1.0 && worst_gain_dip < 1.0,
            "enabling must not dip a sustained note by 1 dB: RMS {worst_rms_dip} dB, gain {worst_gain_dip} dB"
        );
    }

    #[test]
    fn enabling_gate_preserves_sustained_input_near_the_opening_threshold() {
        // These fixtures settle just above the actual opening hysteresis threshold.
        // Constant magnitude exposes slower detector acquisition than the sine note.
        for (label, amplitude) in [
            ("constant", 0.011_407_981),
            ("110 Hz sine", 0.029_287_416),
            ("110 Hz square", 0.011_407_981),
        ] {
            let configured_gate = || {
                let mut gate = NoiseGate::new(FADE_SAMPLE_RATE);
                gate.set_param("gateThreshold", -40.0);
                gate.set_param("gateAttack", 50.0);
                gate.set_param("gateRelease", 5.0);
                gate
            };
            let input_at = |n: usize| {
                let angle = n as f64 * 2.0 * std::f64::consts::PI * 110.0 / 48_000.0;
                match label {
                    "110 Hz sine" => amplitude * angle.sin() as f32,
                    "110 Hz square" if angle.sin() < 0.0 => -amplitude,
                    _ => amplitude,
                }
            };
            let mut reference = configured_gate();
            reference.set_param("gateEnabled", 1.0);
            let mut switched = configured_gate();
            for n in 0..48_000 {
                let input = input_at(n);
                reference.process_sample(input);
                assert_eq!(switched.process_sample(input).to_bits(), input.to_bits());
            }
            switched.set_param("gateEnabled", 1.0);
            let opening_threshold =
                reference.threshold_linear * (1.0 + reference.hysteresis_linear * 0.5);
            let mut minimum_reference_envelope = f32::INFINITY;
            let mut minimum_gain = 1.0_f32;
            let mut minimum_rms_ratio = 1.0_f32;
            for window in 0..250 {
                let mut reference_energy = 0.0;
                let mut switched_energy = 0.0;
                for sample in 0..48 {
                    let input = input_at(48_000 + window * 48 + sample);
                    let healthy = reference.process_sample(input);
                    let output = switched.process_sample(input);
                    assert!(reference.is_open, "{label}: healthy reference closed");
                    minimum_reference_envelope = minimum_reference_envelope.min(reference.envelope);
                    minimum_gain = minimum_gain.min(switched.gain());
                    reference_energy += healthy * healthy;
                    switched_energy += output * output;
                }
                minimum_rms_ratio =
                    minimum_rms_ratio.min((switched_energy / reference_energy).sqrt());
            }
            let rms_dip_db = -20.0 * minimum_rms_ratio.log10();
            let gain_dip_db = -20.0 * minimum_gain.log10();
            eprintln!("{label}: opening {opening_threshold}, settled detector minimum {minimum_reference_envelope}, worst 1 ms RMS dip {rms_dip_db} dB, gain dip {gain_dip_db} dB");
            assert!(
                minimum_reference_envelope > opening_threshold,
                "{label}: fixture must stay above the actual opening threshold"
            );
            assert!(
                rms_dip_db < 1.0 && gain_dip_db < 1.0,
                "{label}: near-threshold enable dipped: RMS {rms_dip_db} dB, gain {gain_dip_db} dB"
            );
        }
    }

    #[test]
    fn enabling_silence_holds_then_closes_without_rearming_on_parameter_replay() {
        let mut gate = NoiseGate::new(FADE_SAMPLE_RATE);
        gate.set_param("gateRelease", 5.0);
        gate.set_param("gateEnabled", 1.0);
        for remaining in (0..gate.hold_samples).rev() {
            gate.process_sample(0.0);
            gate.set_param("gateEnabled", 1.0);
            assert!(gate.is_open);
            assert_eq!(gate.gain(), 1.0);
            assert_eq!(gate.hold_counter, remaining);
        }
        gate.process_sample(0.0);
        assert!(!gate.is_open);
        assert!(gate.gain() < 1.0);
        for _ in 0..4_800 {
            gate.set_param("gateEnabled", 1.0);
            gate.process_sample(0.0);
        }
        assert!(gate.gain() < 0.001);

        gate.set_param("gateEnabled", 0.0);
        for input in [0.0_f32, -0.0, 0.2, -0.3, f32::NAN, f32::INFINITY] {
            assert_eq!(gate.process_sample(input).to_bits(), input.to_bits());
        }
        gate.set_param("gateEnabled", 1.0);
        assert_eq!(gate.hold_counter, gate.hold_samples);
        gate.reset();
        assert!(!gate.is_open);
        assert_eq!(gate.hold_counter, 0);
        assert_eq!(gate.gain(), gate.floor_gain);
        gate.set_param("gateEnabled", 1.0);
        assert_eq!(
            gate.hold_counter, 0,
            "replaying enabled must preserve reset"
        );
    }

    fn assert_gate_recovers_after_non_finite_input(invalid: f32, initially_open: bool) {
        let configured_gate = || {
            let mut gate = NoiseGate::new(FADE_SAMPLE_RATE);
            gate.set_param("gateEnabled", 1.0);
            gate.set_param("gateThreshold", -40.0);
            gate.set_param("gateAttack", 2.0);
            gate.set_param("gateRelease", 60.0);
            if initially_open {
                for _ in 0..48_000 {
                    gate.process_sample(0.5);
                }
            } else {
                gate.reset();
            }
            gate
        };
        let mut gate = configured_gate();
        let mut reference = configured_gate();
        assert_eq!(gate.is_open, initially_open);

        let invalid_output = gate.process_sample(invalid);
        if invalid.is_nan() {
            assert!(invalid_output.is_nan(), "output-boundary scrub owns NaN");
        } else {
            assert_eq!(
                invalid_output, invalid,
                "output-boundary scrub owns infinity"
            );
        }
        // envelope_db clamps its readout, so also inspect the recursive state directly.
        assert!(
            gate.envelope.is_finite(),
            "invalid input poisoned the detector"
        );
        assert!(gate.envelope_db().is_finite());
        assert!(gate.gain().is_finite(), "invalid input poisoned the gain");

        // The healthy reference omits the invalid sample. Matching every finite sample pins
        // attack, detector fall, hold and release timing, including closing and reopening.
        for (input, samples, should_open) in [
            (0.5, 48_000, true),
            (0.0, 96_000, false),
            (0.5, 48_000, true),
        ] {
            for _ in 0..samples {
                let output = gate.process_sample(input);
                assert!(output.is_finite(), "finite input must resume finite output");
                assert_eq!(output, reference.process_sample(input));
                assert_eq!(gate.envelope, reference.envelope);
                assert_eq!(gate.gain(), reference.gain());
                assert_eq!(gate.is_open, reference.is_open);
                assert_eq!(gate.hold_counter, reference.hold_counter);
            }
            assert_eq!(gate.is_open, should_open);
            if should_open {
                assert!(gate.gain() > 0.999, "the note must reopen the gate");
            } else {
                assert!(gate.gain() < 0.001, "silence must close to the noise floor");
            }
        }
    }

    #[test]
    fn open_gate_recovers_after_nan() {
        assert_gate_recovers_after_non_finite_input(f32::NAN, true);
    }

    #[test]
    fn closed_gate_recovers_after_nan() {
        assert_gate_recovers_after_non_finite_input(f32::NAN, false);
    }

    #[test]
    fn open_gate_recovers_after_infinity() {
        assert_gate_recovers_after_non_finite_input(f32::INFINITY, true);
    }

    #[test]
    fn closed_gate_recovers_after_infinity() {
        assert_gate_recovers_after_non_finite_input(f32::INFINITY, false);
    }

    /// A one-pole fade crosses 10 % to 90 % of its swing in ln(9) time constants.
    const TEN_TO_NINETY_TIME_CONSTANTS: f32 = 2.197_224_6;

    /// Opening (10 % to 90 %) and closing (90 % to 10 %) fade times in ms of the gain swing
    /// between the closed floor and unity, for a 0.2 step that sits 36 dB above a -50 dB
    /// threshold and then stops.
    fn gate_fade_times_ms(attack_ms: f32, release_ms: f32) -> (f32, f32) {
        let mut gate = NoiseGate::new(FADE_SAMPLE_RATE);
        gate.set_param("gateEnabled", 1.0);
        gate.set_param("gateThreshold", -50.0);
        gate.set_param("gateAttack", attack_ms);
        gate.set_param("gateRelease", release_ms);
        gate.reset();

        let floor = gate.gain();
        let low = floor + 0.1 * (1.0 - floor);
        let high = floor + 0.9 * (1.0 - floor);
        let samples = (FADE_SAMPLE_RATE * 2.0) as usize;
        let to_ms = |count: usize| count as f32 * 1_000.0 / FADE_SAMPLE_RATE;

        let mut rose_past_low = None;
        let mut rose_past_high = None;
        for n in 0..samples {
            gate.process_sample(0.2);
            let gain = gate.gain();
            if rose_past_low.is_none() && gain >= low {
                rose_past_low = Some(n);
            }
            if rose_past_high.is_none() && gain >= high {
                rose_past_high = Some(n);
            }
        }

        let mut fell_past_high = None;
        let mut fell_past_low = None;
        for n in 0..samples {
            gate.process_sample(0.0);
            let gain = gate.gain();
            if fell_past_high.is_none() && gain <= high {
                fell_past_high = Some(n);
            }
            if fell_past_low.is_none() && gain <= low {
                fell_past_low = Some(n);
            }
        }

        let opening = rose_past_high.expect("gate never opened past 90 %")
            - rose_past_low.expect("gate never opened past 10 %");
        let closing = fell_past_low.expect("gate never closed past 10 %")
            - fell_past_high.expect("gate never closed past 90 %");
        (to_ms(opening), to_ms(closing))
    }

    fn assert_fade_tracks(label: &str, measured_ms: f32, time_constant_ms: f32) {
        let expected = TEN_TO_NINETY_TIME_CONSTANTS * time_constant_ms;
        assert!(
            (measured_ms - expected).abs() <= expected * 0.05,
            "{label}: measured {measured_ms} ms, expected {expected} ms (ln 9 x {time_constant_ms} ms, within 5 %)"
        );
    }

    #[test]
    fn gate_opening_fade_follows_attack_and_ignores_release() {
        let (fast_open, fast_close) = gate_fade_times_ms(1.0, 100.0);
        let (slow_open, slow_close) = gate_fade_times_ms(8.0, 100.0);
        eprintln!(
            "attack 1, release 100: open {fast_open} ms, close {fast_close} ms; attack 8, release 100: open {slow_open} ms, close {slow_close} ms"
        );

        assert_fade_tracks("opening at attack 1", fast_open, 1.0);
        assert_fade_tracks("opening at attack 8", slow_open, 8.0);
        assert_fade_tracks("closing at attack 1, release 100", fast_close, 100.0);
        assert_fade_tracks("closing at attack 8, release 100", slow_close, 100.0);
    }

    #[test]
    fn gate_closing_fade_follows_release_and_ignores_attack() {
        let (short_open, short_close) = gate_fade_times_ms(2.0, 60.0);
        let (long_open, long_close) = gate_fade_times_ms(2.0, 250.0);
        eprintln!(
            "attack 2, release 60: open {short_open} ms, close {short_close} ms; attack 2, release 250: open {long_open} ms, close {long_close} ms"
        );

        assert_fade_tracks("closing at release 60", short_close, 60.0);
        assert_fade_tracks("closing at release 250", long_close, 250.0);
        assert_fade_tracks("opening at attack 2, release 60", short_open, 2.0);
        assert_fade_tracks("opening at attack 2, release 250", long_open, 2.0);
    }

    const NOTE_FREQUENCY_HZ: f32 = 110.0;

    /// Time in ms from an abrupt stop of a 110 Hz sine peaking at `peak_dbfs` until the gate gain
    /// first leaves unity, averaged over stop phases spread across one sine period. The engine's
    /// own gain is read, so the 20 ms hold and the detector fall are both measured, not assumed.
    fn gate_close_onset_ms(peak_dbfs: f32, release_ms: f32) -> f32 {
        const PHASES: usize = 8;
        let amplitude = 10.0_f32.powf(peak_dbfs / 20.0);
        let period = (FADE_SAMPLE_RATE / NOTE_FREQUENCY_HZ) as usize;
        let sine = |n: usize| {
            (n as f32 * 2.0 * std::f32::consts::PI * NOTE_FREQUENCY_HZ / FADE_SAMPLE_RATE).sin()
                * amplitude
        };

        let total: f32 = (0..PHASES)
            .map(|phase| {
                let mut gate = NoiseGate::new(FADE_SAMPLE_RATE);
                gate.set_param("gateEnabled", 1.0);
                gate.set_param("gateThreshold", -60.0);
                gate.set_param("gateAttack", 2.0);
                gate.set_param("gateRelease", release_ms);

                let settle = FADE_SAMPLE_RATE as usize + phase * period / PHASES;
                for n in 0..settle {
                    gate.process_sample(sine(n));
                }
                assert!(
                    gate.gain() > 0.999,
                    "gate should be fully open while the note sounds, got {}",
                    gate.gain()
                );

                let limit = (FADE_SAMPLE_RATE * 3.0) as usize;
                let left_unity = (0..limit)
                    .find(|_| {
                        gate.process_sample(0.0);
                        gate.gain() < 0.999
                    })
                    .expect("gate gain never left unity after the note stopped");
                (left_unity + 1) as f32 * 1_000.0 / FADE_SAMPLE_RATE
            })
            .sum();
        total / PHASES as f32
    }

    fn assert_close_onset(peak_dbfs: f32, release_ms: f32, expected_ms: f32) {
        let measured = gate_close_onset_ms(peak_dbfs, release_ms);
        eprintln!("{peak_dbfs} dBFS, release {release_ms}: close onset {measured} ms");
        assert!(
            (measured - expected_ms).abs() <= 3.0,
            "{peak_dbfs} dBFS peak at release {release_ms}: close onset {measured} ms, expected {expected_ms} ms (20 ms hold plus the detector fall at 0.6 x release, within 3 ms)"
        );
    }

    #[test]
    fn gate_close_onset_is_hold_plus_detector_fall_from_the_note_level() {
        assert_close_onset(-40.0, 60.0, 106.0);
        assert_close_onset(-40.0, 250.0, 383.0);
        assert_close_onset(-26.0, 60.0, 164.0);
        assert_close_onset(-26.0, 250.0, 624.0);
    }

    #[test]
    fn input_modes_are_not_interchangeable() {
        let instrument = conditioned_burst_metrics(0.0);
        let line = conditioned_burst_metrics(1.0);
        let reamp = conditioned_burst_metrics(2.0);
        let line_diff = (instrument.0 - line.0).abs()
            + (instrument.1 - line.1).abs()
            + (instrument.2 - line.2).abs();
        let reamp_diff = (instrument.0 - reamp.0).abs()
            + (instrument.1 - reamp.1).abs()
            + (instrument.2 - reamp.2).abs();

        assert!(
            line_diff > 0.035 && reamp_diff > 0.05,
            "input modes should not collapse into the same conditioner response (instrument={instrument:?}, line={line:?}, reamp={reamp:?})"
        );
    }

    #[test]
    fn instrument_mode_preserves_more_pick_attack_than_reamp() {
        let (instrument_peak, instrument_edge, _) = conditioned_burst_metrics(0.0);
        let (reamp_peak, reamp_edge, _) = conditioned_burst_metrics(2.0);

        assert!(
            instrument_peak > reamp_peak + 0.015 && instrument_edge > reamp_edge + 0.01,
            "instrument mode should preserve more pick attack than reamp (instrument_peak={instrument_peak}, reamp_peak={reamp_peak}, instrument_edge={instrument_edge}, reamp_edge={reamp_edge})"
        );
    }

    #[test]
    fn line_mode_is_more_padded_than_instrument() {
        let (instrument_peak, _, instrument_body) = conditioned_burst_metrics(0.0);
        let (line_peak, _, line_body) = conditioned_burst_metrics(1.0);

        assert!(
            line_peak + 0.02 < instrument_peak && line_body + 0.015 < instrument_body,
            "line mode should stay more padded than instrument (instrument_peak={instrument_peak}, line_peak={line_peak}, instrument_body={instrument_body}, line_body={line_body})"
        );
    }

    fn assert_conditioner_recovers_after_non_finite_input(
        input_mode: f32,
        invalid: f32,
        warmed_up: bool,
    ) {
        let sample_rate = 48_000.0;
        let configured = || {
            let mut cond = InputConditioner::new(sample_rate);
            cond.set_param("inputMode", input_mode);
            cond.set_param("inputGain", 6.0);
            cond.set_param("inputImpedance", 1_000.0);
            if warmed_up {
                for n in 0..256 {
                    let phase = (n as f32 * 2.0 * std::f32::consts::PI * 220.0) / sample_rate;
                    cond.process_sample(phase.sin() * 0.35);
                }
            }
            cond
        };

        let mut cond = configured();
        let mut reference = configured();
        let (pre_imp, pre_tilt) = cond.filter_states();
        if warmed_up {
            assert!(
                pre_imp != 0.0 && pre_tilt != 0.0,
                "warmed-up conditioner must have nonzero filter state (imp={pre_imp}, tilt={pre_tilt})"
            );
        } else {
            assert_eq!(pre_imp, 0.0);
            assert_eq!(pre_tilt, 0.0);
        }

        let invalid_out = cond.process_sample(invalid);
        if invalid.is_nan() {
            assert!(
                invalid_out.is_nan(),
                "mode {input_mode}, warmed_up {warmed_up}: NaN must survive for output-boundary scrub"
            );
        } else {
            assert_eq!(
                invalid_out.to_bits(),
                invalid.to_bits(),
                "mode {input_mode}, warmed_up {warmed_up}: infinity must survive for output-boundary scrub"
            );
        }

        let (imp_state, tilt_state) = cond.filter_states();
        assert!(
            imp_state.is_finite() && tilt_state.is_finite(),
            "mode {input_mode}, warmed_up {warmed_up}, invalid {invalid}: conditioner states poisoned (imp={imp_state}, tilt={tilt_state})"
        );
        assert_eq!(imp_state.to_bits(), pre_imp.to_bits());
        assert_eq!(tilt_state.to_bits(), pre_tilt.to_bits());

        for n in 0..512 {
            let phase = (n as f32 * 2.0 * std::f32::consts::PI * 330.0) / sample_rate;
            let sample = phase.sin() * 0.25;
            let actual = cond.process_sample(sample);
            let expected = reference.process_sample(sample);
            assert!(actual.is_finite());
            assert_eq!(
                actual.to_bits(),
                expected.to_bits(),
                "mode {input_mode}, warmed_up {warmed_up}, invalid {invalid}: finite sample {n} diverged from healthy reference"
            );
        }

        let mut last_silence = 0.0_f32;
        // The 15 Hz DC blocker's tail decays slower than the filter states it replaces.
        for n in 0..8_192 {
            let actual = cond.process_sample(0.0);
            let expected = reference.process_sample(0.0);
            assert!(actual.is_finite());
            assert_eq!(
                actual.to_bits(),
                expected.to_bits(),
                "mode {input_mode}, warmed_up {warmed_up}, invalid {invalid}: silence sample {n} diverged from healthy reference"
            );
            last_silence = actual;
        }
        assert!(
            last_silence.abs() < 1.0e-5,
            "mode {input_mode}, warmed_up {warmed_up}, invalid {invalid}: silence should decay cleanly, got {last_silence}"
        );
    }

    #[test]
    fn input_conditioner_recovers_after_non_finite_inputs_across_modes_and_states() {
        for input_mode in [0.0_f32, 1.0, 2.0] {
            for warmed_up in [false, true] {
                for invalid in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
                    assert_conditioner_recovers_after_non_finite_input(
                        input_mode, invalid, warmed_up,
                    );
                }
            }
        }
    }

    #[test]
    fn input_conditioner_set_param_ignores_non_finite_values() {
        let mut cond = InputConditioner::new(48_000.0);
        cond.set_param("inputMode", 2.0);
        cond.set_param("inputGain", 6.0);
        cond.set_param("inputImpedance", 2_500.0);

        let mut reference = InputConditioner::new(48_000.0);
        reference.set_param("inputMode", 2.0);
        reference.set_param("inputGain", 6.0);
        reference.set_param("inputImpedance", 2_500.0);

        for invalid in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            cond.set_param("inputMode", invalid);
            cond.set_param("inputGain", invalid);
            cond.set_param("inputImpedance", invalid);
        }

        for n in 0..64 {
            let phase = (n as f32 * 2.0 * std::f32::consts::PI * 220.0) / 48_000.0;
            let sample = phase.sin() * 0.25;
            assert_eq!(
                cond.process_sample(sample).to_bits(),
                reference.process_sample(sample).to_bits()
            );
        }
    }

    const DC_BLOCK_TEST_SAMPLE_RATE: f32 = 48_000.0;
    const DC_BLOCK_TEST_PARTIAL_COUNT: usize = 12;
    const DC_BLOCK_TEST_FUNDAMENTAL_HZ: f32 = 110.0;
    const DC_BLOCK_TEST_RMS: f32 = 0.125_892_54; // -18 dBFS

    fn dc_block_test_input(sample_rate: f32, index: usize, offset: f32) -> f32 {
        let amplitude = DC_BLOCK_TEST_RMS * (2.0 / DC_BLOCK_TEST_PARTIAL_COUNT as f32).sqrt();
        let mut sample = offset;
        for partial in 1..=DC_BLOCK_TEST_PARTIAL_COUNT {
            let frequency = DC_BLOCK_TEST_FUNDAMENTAL_HZ * partial as f32;
            let phase = (index as f32 * std::f32::consts::TAU * frequency) / sample_rate
                + partial as f32 * 0.37;
            sample += amplitude * phase.sin();
        }
        sample
    }

    #[test]
    fn dc_offset_converges_to_the_unbiased_steady_output() {
        let sample_rate = DC_BLOCK_TEST_SAMPLE_RATE;
        let mut unbiased = InputConditioner::new(sample_rate);
        let mut biased = InputConditioner::new(sample_rate);

        let settle_samples = 96_000; // 2 s, about 188 blocker time constants
        let window_samples = 4_800; // 100 ms: integer cycles for every 110 Hz partial
        let mut early_difference = 0.0_f64;
        let mut early_count = 0_usize;
        let mut late_difference = 0.0_f64;
        let mut late_difference_energy = 0.0_f64;

        for n in 0..settle_samples + window_samples {
            let unbiased_out = unbiased.process_sample(dc_block_test_input(sample_rate, n, 0.0));
            let biased_out = biased.process_sample(dc_block_test_input(sample_rate, n, 0.1));
            let difference = (biased_out - unbiased_out) as f64;
            if n < 480 {
                early_difference += difference;
                early_count += 1;
            }
            if n >= settle_samples {
                late_difference += difference;
                late_difference_energy += difference * difference;
            }
        }

        let early_mean = early_difference / early_count as f64;
        let late_mean = late_difference / window_samples as f64;
        let late_rms = (late_difference_energy / window_samples as f64).sqrt();
        eprintln!(
            "offset output difference: early mean {early_mean}, late mean {late_mean}, late RMS {late_rms}"
        );
        assert!(
            early_mean.abs() > 0.05,
            "the +0.1 offset must produce an audible DC bias before settling, got mean {early_mean}"
        );
        assert!(
            late_mean.abs() < 1.0e-4,
            "the conditioner must converge to the unbiased steady output: late mean difference {late_mean} is not below 1e-4"
        );
        assert!(
            late_rms < 1.0e-4,
            "the conditioner must converge to the unbiased steady output: late RMS difference {late_rms} is not below 1e-4"
        );
    }

    #[test]
    fn constant_dc_is_attenuated_below_minus_sixty_dbfs_after_settling() {
        let sample_rate = DC_BLOCK_TEST_SAMPLE_RATE;
        let mut conditioner = InputConditioner::new(sample_rate);
        let settle_samples = 96_000; // 2 s
        let window_samples = 4_800; // 100 ms
        let mut early_sum = 0.0_f64;
        let mut late_sum = 0.0_f64;

        for n in 0..settle_samples + window_samples {
            let output = conditioner.process_sample(0.1);
            if n < 480 {
                early_sum += output as f64;
            }
            if n >= settle_samples {
                late_sum += output as f64;
            }
        }

        let early_mean = early_sum / 480.0;
        let late_mean = late_sum / window_samples as f64;
        let late_dbfs = 20.0 * late_mean.abs().max(1.0e-12).log10();
        eprintln!("constant DC: early mean {early_mean}, late mean {late_mean} ({late_dbfs} dBFS)");
        assert!(
            early_mean > 0.05,
            "the assertion must observe a real DC offset before it decays, got early mean {early_mean}"
        );
        assert!(
            late_mean.abs() < 1.0e-3,
            "a constant 0.1 DC offset must settle below -60 dBFS, got mean {late_mean} ({late_dbfs} dBFS)"
        );
    }

    #[test]
    fn reset_clears_the_conditioner_dc_blocker_history() {
        let sample_rate = DC_BLOCK_TEST_SAMPLE_RATE;
        let mut used = InputConditioner::new(sample_rate);
        for _ in 0..4_800 {
            used.process_sample(0.5);
        }
        used.reset();
        let mut fresh = InputConditioner::new(sample_rate);
        for n in 0..4_096 {
            let used_output = used.process_sample(0.5);
            let fresh_output = fresh.process_sample(0.5);
            assert_eq!(
                used_output.to_bits(),
                fresh_output.to_bits(),
                "sample {n} after reset must match a fresh conditioner: used {used_output}, fresh {fresh_output}"
            );
        }
    }
}
