//! ProofChamber processing path and its output saturation.

use std::f32::consts::TAU;

use crate::decay_eq::{one_pole_magnitude, NUM_PROBES};

use super::chamber::{ProofChamber, GRAVITY_TILT_SPAN, LEFT_MOD_AP_DELAY, RIGHT_MOD_AP_DELAY};
use super::primitives::scale_delay;

impl ProofChamber {
    pub fn process(&mut self, left: &mut [f32], right: &mut [f32]) {
        let target_decay = if self.freeze { 1.0 } else { self.decay };
        let input_gain = if self.freeze { 0.0 } else { 1.0 };
        let alpha = self.smooth_coeff;
        let damp = if self.freeze { 0.0 } else { self.damping };
        let shimmer_enabled = self.shimmer && !self.freeze;
        self.shimmer_left.enabled = shimmer_enabled;
        self.shimmer_right.enabled = shimmer_enabled;

        // Update damping coefficients
        self.left_damp.coeff = damp;
        self.right_damp.coeff = damp;

        // Linked decay_diffusion_2, tilted by gravity.
        //
        // `gravity` was accepted by `set_param`, clamped, stored — and never
        // read. The knob moved on the *default* algorithm and the render was
        // bit-identical across the whole declared range, which is the same
        // defect class as `early_late`, `saturation_type` and `density` before
        // them, and worse than all three because nothing had to be selected
        // for a user to meet it.
        //
        // What it should do was already written down twice: the field is
        // documented as "-1 to +1: negative = reverse swell, positive =
        // normal", and the tank allpass below carried the comment "gravity
        // adjusts coefficient distribution". Those agree. A larger allpass
        // coefficient smears more of each pass into later ones — energy
        // arrives late, which is the swell — and a smaller one lets the signal
        // through sooner, which is an ordinary decay. So gravity tilts that
        // coefficient, and nothing else.
        //
        // The tilt is exactly 1.0 at the shipped default of 0.5, so a project
        // that never wrote `gravity` renders bit-identically to what it
        // rendered before the parameter did anything — the same constraint
        // `density` was built to (`-0.70 * d`, neutral at its own default of
        // 1.0). `plate_parameter_surface.rs` asserts that identity rather than
        // trusting this comment.
        let dd2 = (target_decay + 0.15).clamp(0.25, 0.50);
        let gravity_tilt = 1.0 - (self.gravity - 0.5) * GRAVITY_TILT_SPAN;
        let tank_ap_gain = (dd2 * gravity_tilt).clamp(0.15, 0.72);
        self.left_ap.gain = tank_ap_gain;
        self.right_ap.gain = tank_ap_gain;

        // Re-tell the decay EQ what the tank is doing, once per block rather
        // than once per sample: `decay` is smoothed over 30 ms and redesigning
        // six biquads per sample would be an order of magnitude more work than
        // the tank itself. Same cadence, and the same reason, as `tank_ap_gain`
        // above.
        //
        // `target_decay` rather than `smooth_decay`, so a frozen tank
        // (`target_decay = 1.0`) hands the stage a per-pass gain of 1.0 and
        // every band designs at 0 dB. That is the correct answer rather than a
        // dodge: with no per-pass loss there is no decay rate for a multiplier
        // to be relative to, and a boost applied to a unity-gain loop is a
        // resonator, not a longer tail.
        let decay_eq_gain = target_decay * target_decay;
        if decay_eq_gain != self.decay_eq_base_gain || damp != self.decay_eq_damping {
            self.decay_eq_base_gain = decay_eq_gain;
            self.decay_eq_damping = damp;

            // The tank's per-pass loss is `decay^2` times the damper's own
            // magnitude, and the damper is a lowpass — so the loss at 8 kHz is
            // nothing like the loss at 100 Hz, and a stage told only the scalar
            // under-corrects wherever the damper bites. The probe grid is the
            // stage's own, so the two describe the same loop.
            let probes = *self.decay_eq_left.probe_frequencies();
            let mut gains = [0.0_f32; NUM_PROBES];
            for (index, freq) in probes.iter().enumerate() {
                gains[index] = decay_eq_gain * one_pole_magnitude(damp, *freq, self.sample_rate);
            }
            self.decay_eq_left.set_loop_gains(&gains);
            self.decay_eq_right.set_loop_gains(&gains);
        }

        let mod_depth = if self.freeze { 0.0 } else { self.mod_depth };

        for i in 0..left.len() {
            // Smooth parameters (30ms ramp prevents clicks)
            self.smooth_decay += alpha * (target_decay - self.smooth_decay);
            self.smooth_mix += alpha * (self.mix - self.smooth_mix);
            let decay = self.smooth_decay;

            let dry_l = left[i];
            let dry_r = right[i];

            // Sum to mono and apply input gain
            let mono = (dry_l + dry_r) * 0.5 * input_gain;

            // Pre-delay
            self.predelay.write(mono);
            let predelay = &self.predelay;
            let predelayed = self.predelay_transition.read(|delay| predelay.read(delay));

            // Early reflections, tapped off the same point the FDN taps.
            let early = self.early_reflections.process(predelayed);

            // Bandwidth filter
            let filtered = self.bandwidth_filter.process(predelayed);

            // Input diffusion (4 series allpasses)
            let mut diffused = filtered;
            for ap in self.input_diffusers.iter_mut() {
                diffused = ap.process(diffused);
            }

            // ── Tank processing ──────────────────────────────────

            // LFO modulation
            let lfo_l = (self.lfo_phase_l * TAU).sin();
            let lfo_r = (self.lfo_phase_r * TAU).sin();
            self.lfo_phase_l += self.mod_rate / self.sample_rate;
            self.lfo_phase_r += (self.mod_rate * 0.707) / self.sample_rate;
            if self.lfo_phase_l >= 1.0 {
                self.lfo_phase_l -= 1.0;
            }
            if self.lfo_phase_r >= 1.0 {
                self.lfo_phase_r -= 1.0;
            }

            let mod_l = self.excursion * 0.5 * mod_depth * lfo_l;
            let mod_r = self.excursion * 0.5 * mod_depth * lfo_r;

            // ── Left half ──
            // Input: diffused signal + cross-feedback from right
            let left_in = diffused + self.right_tank_output * decay;

            // Modulated allpass (using allpass interpolation for fractional delay)
            let base_delay_l = scale_delay(LEFT_MOD_AP_DELAY, self.sample_rate) as f32;
            let mod_delay_l = (base_delay_l + mod_l).max(1.0);
            let ap_read_l = self.left_mod_ap.read_allpass_interp(mod_delay_l);
            let v_l = left_in - self.left_mod_ap_gain * ap_read_l;
            self.left_mod_ap.write(v_l);
            let mod_ap_out_l = ap_read_l + self.left_mod_ap_gain * v_l;

            // Fixed delay 1
            self.left_delay_1.write(mod_ap_out_l);
            let d1_out_l = self.left_delay_1.read(self.scaled_delays[0]);

            // Damping + decay
            let damped_l = self.left_damp.process(d1_out_l);
            let mut decayed_l = damped_l * decay;

            // Per-band decay shaping, immediately after the per-pass gain it is
            // expressed relative to and *before* the saturator, so the
            // saturator stays the last nonlinearity in the loop and can still
            // catch a boosted band.
            decayed_l = self.decay_eq_left.process(decayed_l);

            // Soft saturation (before allpass, per Erbe-Verb design)
            if self.saturation_enabled {
                decayed_l = soft_saturate(decayed_l, self.saturation_type);
            }

            // Tank allpass. Its coefficient is set once per block above, from
            // the decay-linked `dd2` tilted by `gravity`.
            let ap_out_l = self.left_ap.process(decayed_l);

            // Shimmer: blend the pitch-shifted signal into the tank feedback.
            let shimmer_l = self.shimmer_left.process(ap_out_l);

            // Fixed delay 2
            self.left_delay_2.write(shimmer_l);
            self.left_tank_output = self.left_delay_2.read(self.scaled_delays[2]);

            // ── Right half ──
            let right_in = diffused + self.left_tank_output * decay;

            let base_delay_r = scale_delay(RIGHT_MOD_AP_DELAY, self.sample_rate) as f32;
            let mod_delay_r = (base_delay_r + mod_r).max(1.0);
            let ap_read_r = self.right_mod_ap.read_allpass_interp(mod_delay_r);
            let v_r = right_in - self.right_mod_ap_gain * ap_read_r;
            self.right_mod_ap.write(v_r);
            let mod_ap_out_r = ap_read_r + self.right_mod_ap_gain * v_r;

            self.right_delay_1.write(mod_ap_out_r);
            let d1_out_r = self.right_delay_1.read(self.scaled_delays[3]);

            let damped_r = self.right_damp.process(d1_out_r);
            let mut decayed_r = damped_r * decay;

            decayed_r = self.decay_eq_right.process(decayed_r);

            if self.saturation_enabled {
                decayed_r = soft_saturate(decayed_r, self.saturation_type);
            }

            let ap_out_r = self.right_ap.process(decayed_r);

            let shimmer_r = self.shimmer_right.process(ap_out_r);

            self.right_delay_2.write(shimmer_r);
            self.right_tank_output = self.right_delay_2.read(self.scaled_delays[5]);

            // ── Stereo output (14 taps) ──────────────────────────

            let mut wet_l = 0.0_f32;
            let mut wet_r = 0.0_f32;

            for &(line, pos, gain) in &self.scaled_taps_l {
                let sample = match line {
                    0 => self.left_delay_1.tap(pos),
                    1 => self.left_ap.tap(pos),
                    2 => self.left_delay_2.tap(pos),
                    3 => self.right_delay_1.tap(pos),
                    4 => self.right_ap.tap(pos),
                    5 => self.right_delay_2.tap(pos),
                    _ => 0.0,
                };
                wet_l += sample * gain;
            }

            for &(line, pos, gain) in &self.scaled_taps_r {
                let sample = match line {
                    0 => self.left_delay_1.tap(pos),
                    1 => self.left_ap.tap(pos),
                    2 => self.left_delay_2.tap(pos),
                    3 => self.right_delay_1.tap(pos),
                    4 => self.right_ap.tap(pos),
                    5 => self.right_delay_2.tap(pos),
                    _ => 0.0,
                };
                wet_r += sample * gain;
            }

            // ── Early/late balance ───────────────────────────────
            //
            // Same formula as `FdnReverb::process`, so the knob reads the same
            // on both engines. Placed *before* the output EQ and width rather
            // than after, where the FDN puts it: this engine has an output
            // stage and the FDN does not, and blending afterwards would leave
            // the early half unfiltered — Hi Cut, Lo Cut and Width would go
            // progressively inert as the knob turned down, trading one dead
            // control for three.
            let el = self.early_late_balance;
            wet_l = early * (1.0 - el) + wet_l * el;
            wet_r = early * (1.0 - el) + wet_r * el;

            // Output EQ and stereo width — the shared wet-path stage.
            (wet_l, wet_r) = self.output.process(wet_l, wet_r);

            // Mix
            let m = self.smooth_mix;
            left[i] = dry_l * (1.0 - m) + wet_l * m;
            right[i] = dry_r * (1.0 - m) + wet_r * m;
        }
    }
}

/// Soft saturation — prevents runaway at infinite sustain.
/// Placed before the mixing matrix, per delay line.
#[inline]
fn soft_saturate(x: f32, saturation_type: u8) -> f32 {
    match saturation_type {
        0 => {
            // Fast tanh approximation (Aleksey Vaneev, KVR)
            let x2 = x * x;
            x * (27.0 + x2) / (27.0 + 9.0 * x2)
        }
        1 => {
            // Chebyshev 3rd-degree (Erbe-Verb style): f(x) = x - x³/3
            // Only 3rd-harmonic distortion
            let clamped = x.clamp(-1.5, 1.5);
            clamped - clamped * clamped * clamped / 3.0
        }
        _ => {
            // Hard clip
            x.clamp(-1.0, 1.0)
        }
    }
}
