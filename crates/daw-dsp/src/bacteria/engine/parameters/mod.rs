use super::super::crossover::CrossoverSlope;
use super::super::modulation::LfoShape;
use super::routing::RoutingMode;
use super::BacteriaEngine;
use super::MAX_BANDS;
use crate::params::MIX;
use crate::primitives::db_to_linear;

#[cfg(test)]
mod tests;

/// Lowest and highest frequency a crossover corner may be placed at.
///
/// Mirrors the descriptor's declared 20 Hz–20 kHz range and the clamp
/// `CrossoverEngine::set_bands` applies on the way into the biquads, so the
/// stored corner and the running filter cannot disagree.
const MIN_CROSSOVER_HZ: f32 = 20.0;
const MAX_CROSSOVER_HZ: f32 = 20_000.0;

impl BacteriaEngine {
    pub(super) fn apply_param(&mut self, name: &str, value: f32) {
        // Parse band-prefixed params: "band0_drive", "band1_filterCutoff", etc.
        // Only a digit after "band" makes it one — "bandCount" and friends must
        // fall through to the match below, not be swallowed by an early return.
        if name.starts_with("band") && name.len() > 5 {
            if let Some(idx_char) = name.chars().nth(4) {
                if let Some(band_idx) = idx_char.to_digit(10) {
                    let band_idx = band_idx as usize;
                    if band_idx < MAX_BANDS {
                        let param_name = &name[6..]; // skip "bandN_"
                        self.bands[band_idx].set_param(param_name, value);
                    }
                    return;
                }
            }
        }

        // Step sequencer steps: "stepSeqVal_N"
        if let Some(step) = name.strip_prefix("stepSeqVal_") {
            if let Ok(idx) = step.parse::<usize>() {
                self.step_seq.set_step(idx, value);
            }
            return;
        }

        match name {
            // Global
            "inputGain" => self.input_gain.set_target(db_to_linear(value)),
            "outputGain" => self.output_gain.set_target(db_to_linear(value)),
            MIX => self.mix.set_target(value),
            "bypass" => self.bypassed = value > 0.5,

            // Crossover
            "bandCount" => {
                self.band_count = (value as usize).clamp(1, MAX_BANDS);
                self.crossover
                    .set_bands(self.band_count, &self.crossover_freqs);
            }
            "crossoverFreq1" => self.set_crossover(0, value),
            "crossoverFreq2" => self.set_crossover(1, value),
            "crossoverFreq3" => self.set_crossover(2, value),
            "crossoverFreq4" => self.set_crossover(3, value),
            "crossoverFreq5" => self.set_crossover(4, value),
            // Slope selects the LR order (12/24/36/48 dB/oct → LR2/4/6/8);
            // mode selects minimum-phase IIR or the linear-phase FIR pair.
            // Both reconfigure every point — the split these change is the
            // device's core behaviour, not a stored chip value (#2400).
            "crossoverSlope" => self.crossover.set_slope(
                CrossoverSlope::from_index(value as u32),
                &self.crossover_freqs,
            ),
            "crossoverMode" => self.crossover.set_mode(value > 0.5, &self.crossover_freqs),

            // Routing
            "globalRouting" => self.routing = RoutingMode::from_index(value as u32),

            // Macros
            "macro1" => self.set_macro(0, value),
            "macro2" => self.set_macro(1, value),
            "macro3" => self.set_macro(2, value),
            "macro4" => self.set_macro(3, value),
            "macro5" => self.set_macro(4, value),
            "macro6" => self.set_macro(5, value),
            "macro7" => self.set_macro(6, value),
            "macro8" => self.set_macro(7, value),

            // LFO
            "lfo1Rate" => self.lfo1.set_rate(value),
            "lfo1Shape" => self.lfo1.set_shape(LfoShape::from_index(value as u32)),
            "lfo1Amount" => self.lfo1.set_amount(value),
            "lfo2Rate" => self.lfo2.set_rate(value),
            "lfo2Shape" => self.lfo2.set_shape(LfoShape::from_index(value as u32)),
            "lfo2Amount" => self.lfo2.set_amount(value),

            // Envelope follower
            "envFollowerAttack" => self.env_follower.set_attack(value),
            "envFollowerRelease" => self.env_follower.set_release(value),

            // Lorenz
            "lorenzSigma" => self.lorenz.sigma = value,
            "lorenzRho" => self.lorenz.rho = value,
            "lorenzBeta" => self.lorenz.beta = value,
            "lorenzSpeed" => self.lorenz.speed = value,

            // Step sequencer
            "stepSeqSteps" => self.step_seq.num_steps = (value as usize).clamp(1, 32),
            "stepSeqRate" => self.step_seq.rate = value.max(0.01),

            // Per-band params without prefix go to all bands
            _ => {
                for band in &mut self.bands {
                    band.set_param(name, value);
                }
            }
        }
    }

    /// Move one crossover corner, keeping the set of corners in ascending
    /// order.
    ///
    /// The corners are consumed by `CrossoverEngine::set_bands` as a cascade —
    /// corner `i` splits what corner `i-1` passed upward — so an inverted pair
    /// does not produce an unusual split, it produces a broken one: the band
    /// between them is a low-pass of a higher high-pass and carries nothing,
    /// while its content stays folded into a neighbour. Nothing said so; the
    /// band meter simply sat at zero.
    ///
    /// Ordering is restored by yielding the *neighbours*, not by clamping the
    /// value that was just written. Clamping is what a fader does under a
    /// mouse, and it is wrong here because this setter is also the path a
    /// preset load and an automation lane take: corners arrive one at a time in
    /// descriptor order, so moving a whole set downward would have every corner
    /// blocked by the old one below it and silently land somewhere the caller
    /// never asked for. Yielding neighbours honours the value written every
    /// time and still leaves the array ascending, whatever order the writes
    /// arrive in.
    fn set_crossover(&mut self, index: usize, value: f32) {
        self.crossover_freqs[index] = value.clamp(MIN_CROSSOVER_HZ, MAX_CROSSOVER_HZ);

        for lower in (0..index).rev() {
            self.crossover_freqs[lower] =
                self.crossover_freqs[lower].min(self.crossover_freqs[lower + 1]);
        }
        for higher in index + 1..self.crossover_freqs.len() {
            self.crossover_freqs[higher] =
                self.crossover_freqs[higher].max(self.crossover_freqs[higher - 1]);
        }

        self.crossover
            .set_bands(self.band_count, &self.crossover_freqs);
    }
}
