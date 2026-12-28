//! Expression engine — CC1/CC11/velocity model.
//!
//! Standard levain expression:
//! - Velocity → attack character (initial transient)
//! - CC1 (Mod Wheel) → sustained dynamic level (crossfades between layers)
//! - CC11 (Expression) → overall volume multiplier
//!
//! Dynamic crossfading uses equal-power curves to prevent volume dips.
//! Vibrato LFO with configurable onset delay.

use super::types::*;
use super::voice::OnePoleSmoother;

// ---------------------------------------------------------------------------
// Dynamic layer crossfader
// ---------------------------------------------------------------------------

/// Manages real-time crossfading between dynamic layers based on CC1.
pub struct DynamicCrossfader {
    /// Current smoothed CC1 value (0.0 - 1.0).
    cc1: OnePoleSmoother,
    /// CC curve shape.
    pub curve: CcCurve,
}

impl DynamicCrossfader {
    pub fn new(sample_rate: f32, crossfade_time: f32) -> Self {
        Self {
            cc1: OnePoleSmoother::new(0.5, crossfade_time, sample_rate),
            curve: CcCurve::SCurve,
        }
    }

    /// Set CC1 target value (0-127 mapped to 0.0-1.0).
    pub fn set_cc1(&mut self, value: u8) {
        let normalized = self.apply_curve(value as f32 / 127.0);
        self.cc1.set_target(normalized);
    }

    pub(super) fn set_crossfade_time(&mut self, seconds: f32) {
        self.cc1.set_time_constant(seconds);
    }

    /// Advance the CC1 smooth over `frames` rendered samples and return the
    /// smoothed position.
    pub(super) fn advance(&mut self, frames: usize) -> f32 {
        self.cc1.advance(frames)
    }

    /// The CC1 position `frames` samples after `start` moving toward
    /// `target`, without changing this crossfader's state.
    pub(super) fn value_after(&self, start: f32, target: f32, frames: usize) -> f32 {
        self.cc1.value_after(start, target, frames)
    }

    pub(super) fn cc1_target(&self) -> f32 {
        self.cc1.target
    }

    /// Snap the smoothed position, the production seam #8756's layer tests
    /// use to settle the weighting without waiting out the time constant.
    pub(super) fn reset_cc1_step(&mut self, current: f32) {
        self.cc1.current = current;
    }

    pub fn current_cc1(&self) -> f32 {
        self.cc1.current
    }

    fn apply_curve(&self, x: f32) -> f32 {
        match self.curve {
            CcCurve::Linear => x,
            CcCurve::SCurve => {
                // Smooth S-curve: 3x^2 - 2x^3.
                let x = x.clamp(0.0, 1.0);
                x * x * (3.0 - 2.0 * x)
            }
            CcCurve::Logarithmic => {
                // Log-like curve: maps [0,1] → [0,1]. Clamp to 0.01 to avoid negatives.
                let x = x.clamp(0.01, 1.0);
                ((x.ln() + 4.6) / 4.6).max(0.0)
            }
        }
    }
}

/// Equal-power gain of a voice's two attached velocity layers at a smoothed
/// CC1 position (0.0 - 1.0). The two attached zones' velocity-range centres
/// order the pair: the lower layer takes `cos` of the CC1 angle and the higher
/// layer `sin`, across the whole CC1 range rather than a clamped slice of it.
/// So CC1 0 leaves the lower layer at full weight, CC1 127 the higher, every
/// intermediate value blends them by an equal-power curve, and neither weight
/// is ever zero for both streams. The tiny negative `f32` cosine at π/2 is
/// clamped to zero so a weight never becomes negative.
pub(super) fn dynamic_layer_gains(
    cc1: f32,
    primary_center: f32,
    secondary_center: f32,
) -> (f32, f32) {
    let (sin, cos) = (cc1.clamp(0.0, 1.0) * std::f32::consts::FRAC_PI_2).sin_cos();
    let (sin, cos) = (sin.max(0.0), cos.max(0.0));
    if primary_center <= secondary_center {
        (cos, sin)
    } else {
        (sin, cos)
    }
}

// ---------------------------------------------------------------------------
// Expression state (per-instrument)
// ---------------------------------------------------------------------------

pub struct ExpressionState {
    /// CC1 mod wheel (0-127).
    pub cc1: u8,
    /// CC11 expression (0-127).
    pub cc11: u8,
    /// CC7 volume (0-127).
    pub cc7: u8,
    /// CC2 vibrato depth (0-127).
    pub cc2: u8,
    /// CC64 sustain pedal — a boolean render of the continuous position:
    /// any nonzero value holds, only 0 lifts.
    pub sustain_pedal: bool,
    /// Smoothed CC11 as gain multiplier.
    pub cc11_gain: OnePoleSmoother,
    /// Dynamic crossfader.
    pub crossfader: DynamicCrossfader,
    /// Vibrato LFO.
    pub vibrato: VibratoLfo,
}

impl ExpressionState {
    pub fn new(sample_rate: f32, config: &ExpressionConfig) -> Self {
        let mut crossfader = DynamicCrossfader::new(sample_rate, config.dynamic_crossfade_time);
        crossfader.curve = config.cc1_curve;

        Self {
            cc1: 64,
            cc11: 127,
            cc7: 100,
            cc2: 0,
            sustain_pedal: false,
            cc11_gain: OnePoleSmoother::new(1.0, 0.02, sample_rate),
            crossfader,
            vibrato: VibratoLfo::new(sample_rate, config),
        }
    }

    /// Handle a MIDI CC message.
    pub fn handle_cc(&mut self, cc: u8, value: u8) {
        match cc {
            1 => {
                self.cc1 = value;
                self.crossfader.set_cc1(value);
            }
            2 => self.cc2 = value,
            7 => self.cc7 = value,
            11 => {
                self.cc11 = value;
                self.cc11_gain.set_target(value as f32 / 127.0);
            }
            // Sustain (CC64) is a continuous position, not a halfway latch:
            // any nonzero value holds the pedal partly down and only 0 lifts
            // it — the app's pedal law, which keeps a stored CC64 row engaged
            // while its value is > 0. A `>= 64` threshold here released
            // positions that law keeps held.
            64 => self.sustain_pedal = value > 0,
            _ => {}
        }
    }

    /// Get the current expression gain (CC11 * CC7).
    #[inline]
    pub fn expression_gain(&mut self) -> f32 {
        let cc11 = self.cc11_gain.tick();
        cc11 * self.volume_gain()
    }

    pub(super) fn current_expression_gain(&self) -> f32 {
        self.cc11_gain.current * self.volume_gain()
    }

    fn volume_gain(&self) -> f32 {
        self.cc7 as f32 / 127.0
    }
}

// ---------------------------------------------------------------------------
// Vibrato config
// ---------------------------------------------------------------------------

/// Shared vibrato parameters. Holds the per-instrument depth/rate/onset
/// derived from CC2; the actual LFO is computed *per voice* in
/// `LevainVoice::update_vibrato_block` so that voices in a section have
/// independent phases and slightly varying rates (spec §4.2).
pub struct VibratoLfo {
    rate: f32,  // Hz, derived from the depth control
    depth: f32, // cents, derived from the depth control
    /// The last depth control input: the CC2 value, or `vibrato_depth`
    /// converted to one. Depth and rate derive from it and the current config,
    /// so a range change re-applies them without a new control message.
    control: u8,
    pub onset_delay: f32, // seconds
    config: ExpressionConfig,
}

impl VibratoLfo {
    pub fn new(_sample_rate: f32, config: &ExpressionConfig) -> Self {
        let mut vibrato = Self {
            rate: 0.0,
            depth: 0.0,
            control: 0,
            onset_delay: config.vibrato_onset_delay,
            config: *config,
        };
        vibrato.apply_depth_control();
        vibrato
    }

    /// Set vibrato depth from CC2 (0-127). Maps CC2 to a depth/rate point
    /// inside the configured range.
    pub fn set_depth_cc(&mut self, cc2: u8) {
        self.control = cc2;
        self.apply_depth_control();
    }

    /// Derive the active depth and rate from the last depth control input and
    /// the configured range. A range change calls this so a sounding note
    /// takes the new endpoints from the control it already holds.
    fn apply_depth_control(&mut self) {
        let normalized = self.control as f32 / 127.0;
        self.depth = self.config.vibrato_depth_min
            + normalized * (self.config.vibrato_depth_max - self.config.vibrato_depth_min);
        self.rate = self.config.vibrato_rate_min
            + normalized * (self.config.vibrato_rate_max - self.config.vibrato_rate_min);
    }

    /// Set the configured maximum depth (cents) and re-derive the active depth.
    pub fn set_depth_max(&mut self, cents: f32) {
        self.config.vibrato_depth_max = cents.max(0.0);
        self.apply_depth_control();
    }

    /// Set the configured maximum rate (Hz) and re-derive the active rate.
    pub fn set_rate_max(&mut self, hz: f32) {
        self.config.vibrato_rate_max = hz.clamp(0.0, 20.0);
        self.apply_depth_control();
    }

    /// Set the configured minimum rate (Hz) and re-derive the active rate.
    pub fn set_rate_min(&mut self, hz: f32) {
        self.config.vibrato_rate_min = hz.clamp(0.0, 20.0);
        self.apply_depth_control();
    }

    /// Current depth in cents.
    pub fn depth_cents(&self) -> f32 {
        self.depth
    }

    /// Current rate in Hz.
    pub fn rate_hz(&self) -> f32 {
        self.rate
    }
}

#[cfg(test)]
mod tests {
    use super::{dynamic_layer_gains, DynamicCrossfader, VibratoLfo};
    use crate::levain::types::ExpressionConfig;

    const SAMPLE_RATE: f32 = 48_000.0;

    /// The active vibrato is derived from the last depth control input and the
    /// configured range: a range change re-derives it from the control the
    /// note already holds, keeping the existing mapping law.
    #[test]
    fn a_range_change_reapplies_the_last_depth_control() {
        let config = ExpressionConfig::default();
        let mut vibrato = VibratoLfo::new(SAMPLE_RATE, &config);
        assert_eq!(vibrato.depth_cents(), config.vibrato_depth_min);
        assert_eq!(vibrato.rate_hz(), config.vibrato_rate_min);

        vibrato.set_depth_cc(127);
        assert_eq!(vibrato.depth_cents(), config.vibrato_depth_max);
        assert_eq!(vibrato.rate_hz(), config.vibrato_rate_max);

        vibrato.set_depth_max(10.0);
        assert_eq!(vibrato.depth_cents(), 10.0);
        assert_eq!(vibrato.rate_hz(), config.vibrato_rate_max);

        vibrato.set_rate_max(2.0);
        vibrato.set_rate_min(1.0);
        assert_eq!(vibrato.depth_cents(), 10.0);
        assert_eq!(vibrato.rate_hz(), 2.0);

        vibrato.set_depth_cc(64);
        let normalized = 64.0 / 127.0;
        assert!((vibrato.depth_cents() - 10.0 * normalized).abs() < 1e-4);
        assert!((vibrato.rate_hz() - (1.0 + normalized)).abs() < 1e-4);

        // At a partial control every setter must follow the mapping, not jump
        // to the range endpoint.
        vibrato.set_depth_max(20.0);
        assert!((vibrato.depth_cents() - 20.0 * normalized).abs() < 1e-4);
        vibrato.set_rate_max(3.0);
        assert!((vibrato.rate_hz() - (1.0 + normalized * (3.0 - 1.0))).abs() < 1e-4);
        vibrato.set_rate_min(0.5);
        assert!((vibrato.rate_hz() - (0.5 + normalized * (3.0 - 0.5))).abs() < 1e-4);
    }

    fn curved_cc1(value: u8) -> f32 {
        let mut crossfader = DynamicCrossfader::new(SAMPLE_RATE, 0.1);
        crossfader.set_cc1(value);
        crossfader.cc1_target()
    }

    /// Every shipped bank's layers are unequal, so a voice's pair must be
    /// ordered by the centres of the actual zones it blends (two 0-63/64-127
    /// string layers, three woodwind layers, four horn layers) rather than a
    /// fixed slot count. Moving CC1 one step must change both weights only a
    /// little, they must stay equal-power and non-negative, the higher layer
    /// weight must not fall, and at least one must always carry signal —
    /// including at CC1 0 and 127.
    #[test]
    fn dynamic_layer_gains_are_equal_power_and_continuous_across_cc1_steps() {
        let layer_pairs = [
            (31.5 / 127.0, 95.5 / 127.0),
            (95.5 / 127.0, 31.5 / 127.0),
            (20.5 / 127.0, 63.0 / 127.0),
            (63.0 / 127.0, 106.0 / 127.0),
            (15.5 / 127.0, 47.5 / 127.0),
            (47.5 / 127.0, 79.0 / 127.0),
            (79.0 / 127.0, 111.0 / 127.0),
        ];

        for (primary_center, secondary_center) in layer_pairs {
            let mut previous: Option<(f32, f32)> = None;
            let mut previous_high = 0.0_f32;
            for value in 0..=127u8 {
                let (primary, secondary) =
                    dynamic_layer_gains(curved_cc1(value), primary_center, secondary_center);
                assert!(primary >= 0.0 && secondary >= 0.0);
                assert!(
                    (primary * primary + secondary * secondary - 1.0).abs() < 1e-4,
                    "CC1 {value}: weights ({primary}, {secondary}) are not equal-power"
                );
                assert!(
                    primary > 1e-4 || secondary > 1e-4,
                    "CC1 {value}: both attached layer streams are silent"
                );
                let high = if primary_center < secondary_center {
                    secondary
                } else {
                    primary
                };
                assert!(
                    high >= previous_high,
                    "CC1 {value}: the higher layer moved down from {previous_high} to {high}"
                );
                previous_high = high;
                if let Some((previous_primary, previous_secondary)) = previous {
                    assert!(
                        (primary - previous_primary).abs() < 0.08
                            && (secondary - previous_secondary).abs() < 0.08,
                        "CC1 {value}: the weights jump from ({previous_primary}, \
                         {previous_secondary}) to ({primary}, {secondary})"
                    );
                }
                previous = Some((primary, secondary));
            }

            let (primary_at_min, secondary_at_min) =
                dynamic_layer_gains(curved_cc1(0), primary_center, secondary_center);
            let (primary_at_max, secondary_at_max) =
                dynamic_layer_gains(curved_cc1(127), primary_center, secondary_center);
            let low_at_min = if primary_center < secondary_center {
                primary_at_min
            } else {
                secondary_at_min
            };
            let high_at_max = if primary_center < secondary_center {
                secondary_at_max
            } else {
                primary_at_max
            };
            assert!(
                low_at_min > 0.999,
                "CC1 0 must leave the lower layer at full weight, got {low_at_min}"
            );
            assert!(
                high_at_max > 0.999,
                "CC1 127 must leave the higher layer at full weight, got {high_at_max}"
            );
        }
    }
}
