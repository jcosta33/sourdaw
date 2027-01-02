//! Microphone position mixing.
//!
//! A multi-mic bank holds one recording per mic position of the same
//! performance, phase-locked across positions (Kontakt/Spitfire-style mic
//! positions). Every note plays every loaded position together; the mixer
//! places each position's own signal chain into the stereo output through
//! that position's level, constant-power pan and on/off switch.
//!
//! The recordings already carry each position's own arrival time and
//! polarity, so the mixer applies neither a delay nor a phase flip.
//!
//! Position state is fixed-size and independent of how many positions the
//! loaded bank declares: hosts send `mic_N_*` parameters before a bank loads,
//! and those settings must still hold once it has.

use super::types::{MicPosition, MAX_MICS};

/// Maximum number of mic positions — the zone map's own mic limit, so every
/// mic a bank can declare has a position here.
pub const MAX_MIC_POSITIONS: usize = MAX_MICS;

/// Level, pan and on/off for every mic position.
#[derive(Default)]
pub struct MicMixer {
    positions: [MicPosition; MAX_MIC_POSITIONS],
}

impl MicMixer {
    /// Set volume for a mic position.
    pub fn set_mic_volume(&mut self, index: usize, volume: f32) {
        if let Some(position) = self.positions.get_mut(index) {
            position.volume = volume;
        }
    }

    /// Set pan for a mic position and recompute cached pan gains.
    pub fn set_mic_pan(&mut self, index: usize, pan: f32) {
        if let Some(position) = self.positions.get_mut(index) {
            position.pan = pan.clamp(-1.0, 1.0);
            position.update_pan_cache();
        }
    }

    /// Enable/disable a mic position.
    pub fn set_mic_enabled(&mut self, index: usize, enabled: bool) {
        if let Some(position) = self.positions.get_mut(index) {
            position.enabled = enabled;
        }
    }

    /// Whether a mic position is enabled.
    #[inline]
    pub fn is_enabled(&self, index: usize) -> bool {
        self.positions
            .get(index)
            .is_some_and(|position| position.enabled)
    }

    /// Place one mic position's stereo `(left, right)` signal into the stereo
    /// output at that position's volume and constant-power stereo balance.
    /// When `sample.0 == sample.1` (a mono source), this reduces to standard
    /// constant-power mono panning. Returns `(left, right)`.
    #[inline]
    pub fn place(&self, index: usize, sample: (f32, f32)) -> (f32, f32) {
        let Some(position) = self.positions.get(index) else {
            return (0.0, 0.0);
        };
        (
            sample.0 * position.volume * position.cached_pan_l,
            sample.1 * position.volume * position.cached_pan_r,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stereo_center_pan_preserves_distinct_and_anticorrelated_channels() {
        let mut mixer = MicMixer::default();
        mixer.set_mic_volume(0, 0.8);
        mixer.set_mic_pan(0, 0.0);

        let expected_gain = 0.8 * 0.5_f32.sqrt();
        let (l, r) = mixer.place(0, (0.6, -0.3));
        assert!((l - 0.6 * expected_gain).abs() < 1e-6);
        assert!((r - (-0.3 * expected_gain)).abs() < 1e-6);

        let (anti_l, anti_r) = mixer.place(0, (0.5, -0.5));
        assert!((anti_l - 0.5 * expected_gain).abs() < 1e-6);
        assert!((anti_r + 0.5 * expected_gain).abs() < 1e-6);
        assert!((anti_l + anti_r).abs() < 1e-6);
    }

    #[test]
    fn hard_left_and_hard_right_isolate_their_channels() {
        let mut mixer = MicMixer::default();
        mixer.set_mic_volume(0, 0.75);

        mixer.set_mic_pan(0, -1.0);
        let (l, r) = mixer.place(0, (0.8, 0.4));
        assert!((l - 0.8 * 0.75).abs() < 1e-6);
        assert_eq!(r, 0.0);

        mixer.set_mic_pan(0, 1.0);
        let (l, r) = mixer.place(0, (0.8, 0.4));
        assert_eq!(l, 0.0);
        assert!((r - 0.4 * 0.75).abs() < 1e-6);
    }

    #[test]
    fn intermediate_pan_shifts_balance_while_keeping_channels_independent() {
        let mut mixer = MicMixer::default();
        mixer.set_mic_volume(0, 1.0);

        mixer.set_mic_pan(0, -0.5);
        let (l, r) = mixer.place(0, (1.0, 0.0));
        assert!((l - 0.75_f32.sqrt()).abs() < 1e-6);
        assert_eq!(r, 0.0);

        let (l, r) = mixer.place(0, (0.0, 1.0));
        assert_eq!(l, 0.0);
        assert!((r - 0.25_f32.sqrt()).abs() < 1e-6);

        mixer.set_mic_pan(0, 0.5);
        let (l, r) = mixer.place(0, (0.8, 0.4));
        assert!((l - 0.8 * 0.25_f32.sqrt()).abs() < 1e-6);
        assert!((r - 0.4 * 0.75_f32.sqrt()).abs() < 1e-6);
    }

    #[test]
    fn mono_source_uses_constant_power_panning() {
        let mut mixer = MicMixer::default();
        mixer.set_mic_volume(0, 1.0);
        mixer.set_mic_pan(0, 0.35);

        let (l, r) = mixer.place(0, (0.9, 0.9));
        let power = l * l + r * r;
        assert!((power - 0.9_f32 * 0.9_f32).abs() < 1e-5);
        assert!(r > l);
    }

    #[test]
    fn out_of_range_mic_index_returns_silence() {
        let mixer = MicMixer::default();
        assert_eq!(mixer.place(MAX_MIC_POSITIONS, (0.8, -0.4)), (0.0, 0.0));
    }
}
