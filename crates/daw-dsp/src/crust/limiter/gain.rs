/// One-pole coefficient for a time constant in milliseconds.
pub(super) fn release_coeff(ms: f32, sample_rate: f32) -> f32 {
    if ms <= 0.0 {
        return 0.0;
    }
    (-1.0 / (ms * 0.001 * sample_rate)).exp()
}

/// The transient branch of the automatic release. Derived from the nominal
/// setting rather than fixed, so an isolated peak always recovers about eight
/// times faster than whatever release is dialled in. Floored at 5 ms, below
/// which the branch tracks the waveform of low-frequency material rather than
/// its envelope.
pub(super) fn fast_release_ms(nominal_ms: f32) -> f32 {
    (nominal_ms * 0.12).max(5.0)
}

/// How far below its running average the applied gain must sit before any of
/// the fast release is blended in, as a fraction of the average. Sustained
/// low-frequency limiting ripples the gain at the tone frequency and dips under
/// its own average every cycle; those dips are shallow where an isolated
/// transient's are deep.
const TRANSIENT_DEADBAND: f32 = 0.05;

/// Per-channel gain state.
#[derive(Clone, Copy)]
pub(super) struct ChannelState {
    pub(super) gain: f32,
    gain_average: f32,
}

impl ChannelState {
    pub(super) fn new() -> Self {
        Self {
            gain: 1.0,
            gain_average: 1.0,
        }
    }
}

/// Coefficients the per-sample gain update needs, lifted out of `&self` so the
/// update can take `&mut ChannelState` without borrowing the whole limiter.
#[derive(Clone, Copy)]
pub(super) struct GainUpdate {
    pub(super) attack_samples: usize,
    pub(super) release_slow: f32,
    pub(super) release_fast: f32,
    pub(super) release_auto: bool,
    pub(super) average_coeff: f32,
}

impl GainUpdate {
    /// Program-dependent release coefficient.
    ///
    /// `gain_average` trails the applied gain. Right after an isolated
    /// transient the applied gain sits far below it, so the release blends
    /// toward the fast branch and the sustained material underneath — which was
    /// never over the ceiling — gets its level back. Under sustained limiting
    /// the average descends to meet the applied gain, the gap collapses, and
    /// the nominal release takes over so the envelope is not tracked into
    /// distortion.
    #[inline]
    fn release_coefficient(&self, state: &ChannelState) -> f32 {
        if !self.release_auto {
            return self.release_slow;
        }
        let transient = if state.gain_average > 1e-6 {
            let gap = ((state.gain_average - state.gain) / state.gain_average).clamp(0.0, 1.0);
            ((gap - TRANSIENT_DEADBAND) / (1.0 - TRANSIENT_DEADBAND))
                .clamp(0.0, 1.0)
                .sqrt()
        } else {
            0.0
        };
        self.release_slow + (self.release_fast - self.release_slow) * transient
    }

    #[inline]
    pub(super) fn advance(&self, state: &mut ChannelState, target: f32) -> f32 {
        if target < state.gain {
            if self.attack_samples == 0 {
                state.gain = target;
            } else {
                let step = 1.0 / self.attack_samples as f32;
                state.gain = (state.gain - step).max(target);
            }
        } else {
            let coefficient = self.release_coefficient(state);
            state.gain = coefficient * state.gain + (1.0 - coefficient) * target;
        }
        state.gain_average =
            self.average_coeff * state.gain_average + (1.0 - self.average_coeff) * state.gain;
        state.gain
    }
}
