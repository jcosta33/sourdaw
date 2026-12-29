//! The hosted Transient Shaper body.

/// The same two-channel scalar adapter the browser exports; gains are the only
/// persistent state. Construction is control-side, processing and reset are bounded.
pub struct TransientShaperBody {
    pub(in crate::scheduler::devices) engine: daw_dsp::toaster::transient::TransientShaperInstance,
    pub(in crate::scheduler::devices) attack_gain: f32,
    pub(in crate::scheduler::devices) sustain_gain: f32,
}

impl TransientShaperBody {
    /// Reset the engine at a bypass edge, so the first un-bypassed audio frame
    /// starts from a fresh detector rather than a stale envelope.
    pub(in crate::scheduler::devices) fn reset(&mut self) {
        self.engine.reset();
    }

    /// Give the dry pass the input rule the engine's process path applies:
    /// a non-finite sample is silence.
    ///
    /// The bypassed pass replaces the body's own process call, so without this
    /// a bypassed Transient Shaper could store or pass a non-finite sample the
    /// active body would have scrubbed.
    pub(in crate::scheduler::devices) fn sanitize_dry_input(
        &self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
    ) {
        for sample in left
            .iter_mut()
            .take(frames)
            .chain(right.iter_mut().take(frames))
        {
            if !sample.is_finite() {
                *sample = 0.0;
            }
        }
    }

    pub(in crate::scheduler::devices) fn set_param(&mut self, name: &str, value: f32) -> bool {
        if !value.is_finite() {
            return false;
        }
        match name {
            "attackGain" => self.attack_gain = value.clamp(0.0, 2.0),
            "sustainGain" => self.sustain_gain = value.clamp(0.0, 2.0),
            _ => return false,
        }
        true
    }

    pub(in crate::scheduler::devices) fn process(
        &mut self,
        left: &mut [f32],
        right: &mut [f32],
        frames: usize,
    ) {
        for sample in left.iter_mut().take(frames) {
            *sample = self
                .engine
                .process_left(*sample, self.attack_gain, self.sustain_gain);
        }
        for sample in right.iter_mut().take(frames) {
            *sample = self
                .engine
                .process_right(*sample, self.attack_gain, self.sustain_gain);
        }
    }
}

#[cfg(test)]
mod tests;
