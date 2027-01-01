// ---------------------------------------------------------------------------
// One-pole smoother
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy)]
pub struct OnePoleSmoother {
    pub current: f32,
    pub target: f32,
    alpha: f32,
    tau_seconds: f32,
    sample_rate: f32,
}

impl OnePoleSmoother {
    pub fn new(initial: f32, tau: f32, sample_rate: f32) -> Self {
        let mut smoother = Self {
            current: initial,
            target: initial,
            alpha: 1.0,
            tau_seconds: tau,
            sample_rate,
        };
        smoother.set_time_constant(tau);
        smoother
    }

    pub(in crate::levain) fn set_time_constant(&mut self, tau: f32) {
        self.tau_seconds = tau;
        self.alpha = self.frame_alpha(1);
    }

    #[inline]
    pub fn set_target(&mut self, value: f32) {
        self.target = value;
    }

    #[inline]
    pub fn tick(&mut self) -> f32 {
        self.current += self.alpha * (self.target - self.current);
        self.current
    }

    #[inline]
    fn frame_alpha(&self, frames: usize) -> f32 {
        if self.tau_seconds > 0.0 {
            1.0 - (-(frames as f32) / (self.tau_seconds * self.sample_rate)).exp()
        } else {
            1.0
        }
    }

    /// Advance over `frames` rendered samples of a constant target and return
    /// the new value.
    ///
    /// `tick` is the one-sample step for a per-sample caller (the voice
    /// amplitude smoother). A control-rate caller that holds this smoother
    /// across a block advances by the frames that block renders: the exact
    /// one-pole step over `frames` samples is
    /// `1 - exp(-frames / (tau * sample_rate))`, so the state after the same
    /// elapsed time is the same however the span is split into blocks.
    #[inline]
    pub fn advance(&mut self, frames: usize) -> f32 {
        if frames == 0 {
            return self.current;
        }
        let alpha = self.frame_alpha(frames);
        self.current += alpha * (self.target - self.current);
        self.current
    }

    /// The value `frames` samples after `start` moving toward `target`,
    /// without changing this smoother's state.
    pub fn value_after(&self, start: f32, target: f32, frames: usize) -> f32 {
        if frames == 0 {
            return start;
        }
        start + self.frame_alpha(frames) * (target - start)
    }

    pub fn snap(&mut self, value: f32) {
        self.current = value;
        self.target = value;
    }
}
